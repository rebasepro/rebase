/**
 * The collections-to-tables codemod: one run, from a project on the
 * `config/collections` layout to `backend/schema` + `frontend/src/cms`.
 *
 * 1. Evaluate the legacy collections as the server's loader does.
 * 2. Lift them (`collectionsToTableDefs`) and print the tables with the shared
 *    printer, splicing in the source of hooks and transforms.
 * 3. Route everything that is presentation to `customizeTable` files, and
 *    Firestore collections to `defineFirestoreCollection`.
 * 4. Move the rest of `config/` and rewire the workspace.
 * 5. Refuse, never guess: any construct that cannot be carried exactly blocks
 *    the write, with the file, the line and what to change.
 * 6. Write under a journal, read the result back through the new pipeline
 *    and require byte-identical SQL; roll back on any difference.
 *
 * `config/` itself is never deleted: the run prints the `git rm -r` line.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { isSchemaDefinitionError } from "@corabase/common";
import { collectionsToTableDefs, isLegacyPostgresCollection, type LegacyCollectionConfig, type LiftResult } from "@corabase/common/migrate";

import { addSourceFile, createAstContext, findCollectionSite, postDeclarationAssignments, toPosix, type TsMorph } from "./ast";
import { nameTables, planBackend } from "./backend";
import { addUnattached, collectComments, placeComments, placeIndexComments } from "./comments";
import { planCustomizations, printCmsIndex } from "./customization";
import { planFirestoreCollection } from "./firestore";
import { findSplitConstants, planSplitConstants } from "./split-constants";
import { rewriteSdkCalls } from "./sdk-calls";
import { planRowShapedHands } from "./row-hands";
import { refreshSkillsStep } from "./skills-step";
import { Journal } from "./journal";
import { createSchemaModuleImporter } from "../../utils/import-schema-module";
import { createShimDir, legacyLoadAliases, movedNameAliases, removeShimDir, type ShimDir } from "./legacy-shims";
import { movedSymbolTable } from "./moved-imports";
import { LegacyLoadError, loadLegacyProject } from "./load-legacy";
import { projectSpecifierStyle, Relocator, writtenSpecifiers } from "./modules";
import type { CollectionEntry, PlanContext } from "./plan-context";
import { note, planFile, relativeToRoot } from "./plan-context";
import {
    planBackendTsconfig,
    planFrontendWiring,
    planStaticAppGuards,
    planManifest,
    planMove,
    planWorkspace,
    findConfigImporters,
    findLegacyApiUses,
    readRawManifest,
    unmovedConfigFiles,
    unimportedConfigModules,
    findLegacyConfigReads,
    findDeployReferences,
    exportedNamesOf,
    keptConfigModules,
    withoutRebaseReexports
} from "./project-files";
import type { CollectionOutcome, MigrateOptions, MigrationReport, PlannedFile } from "./types";
import { deriveStoragePaths } from "./storage-paths";
import { readPathAliases } from "./path-aliases";
import { repointConfigImports, tableUseSteps, type TableHome } from "./repoint";
import { verifyMigration } from "./verify";

/** The directory every table module is written to. */
const SCHEMA_DIR = path.join("backend", "schema");

/** Output paths that must not already hold something else (a re-run must find exactly what it would write). */
function isOwnedOutput(plan: PlanContext, file: string, cmsDir: string | undefined): boolean {
    const relative = relativeToRoot(plan, file);
    return relative.startsWith("backend/schema/") || relative.startsWith("backend/lib/") ||
        relative === "backend/resources.ts" || relative === "backend/storage.ts" || relative.startsWith("backend/generated/") ||
        (cmsDir !== undefined && !path.relative(cmsDir, file).startsWith(".."));
}

/**
 * Whether the project's git tree is clean, or why it is not usable as a safety net.
 *
 * @param root the project root
 */
export function gitState(root: string): { clean: true } | { clean: false; reason: string } {
    const result = spawnSync("git", ["-C", root, "status", "--porcelain", "--untracked-files=normal", "--", "."], { encoding: "utf8" });
    if (result.error || result.status !== 0) {
        return { clean: false, reason: `${root} is not inside a git repository, so a run could not be undone with git. Commit the project first, or pass --force.` };
    }
    const dirty = result.stdout.split("\n").filter(line => line.trim().length > 0);
    if (dirty.length > 0) {
        return { clean: false, reason: `the git tree has ${dirty.length} uncommitted change(s) (${dirty.slice(0, 3).map(line => line.slice(3)).join(", ")}${dirty.length > 3 ? ", …" : ""}). Commit or stash them, so the migration is one reviewable diff — or pass --force.` };
    }
    return { clean: true };
}

function emptyReport(root: string): MigrationReport {
    return { projectRoot: root, status: "blocked", collections: [], files: [], refusals: [], notes: [], manualSteps: [], ruleChanges: [] };
}

/**
 * Run the codemod on one project.
 *
 * The shims the legacy `config/` is loaded with are written into a directory
 * of this run's own, deleted when the run is over — whether it succeeded,
 * refused or threw (see `ShimDir`).
 */
export async function migrateCollectionsToTables(options: MigrateOptions): Promise<MigrationReport> {
    const shimDir = createShimDir();
    try {
        return await migrateWithShims(options, shimDir);
    } finally {
        removeShimDir(shimDir);
    }
}

async function migrateWithShims(options: MigrateOptions, shimDir: ShimDir): Promise<MigrationReport> {
    const root = path.resolve(options.projectRoot);
    const report = emptyReport(root);
    const manifest = readRawManifest(root);
    const configDir = path.resolve(root, manifest.configDir);
    const writes = !options.dryRun && !options.check;

    // After the printed `git rm`: nothing left to read, and the tables are there.
    // That is the end state, not an error — whichever mode asks.
    const collectionsDir = path.join(configDir, "collections");
    if (!fs.existsSync(collectionsDir) && fs.existsSync(path.join(root, SCHEMA_DIR))) {
        report.status = "already-migrated";
        report.notes.push({
            file: toPosix(path.relative(root, collectionsDir)),
            message: `is gone and ${toPosix(SCHEMA_DIR)} exists: the project is already migrated. There is nothing left to compare backend/schema with (--check reads config/collections; run it before the git rm line), and nothing to remove.`
        });
        return report;
    }

    if (writes && !options.force) {
        const state = gitState(root);
        if (!state.clean) {
            report.refusals.push({ file: ".", reason: state.reason });
            return report;
        }
    }

    // `config/` is evaluated with the packages installed now; 0.31 dropped the `defineCollection` its files import.
    // …and with the names 0.31 moved to another package re-exported where the 0.30 files import them.
    const baseAliases = legacyLoadAliases(configDir, shimDir, options.moduleAliases);
    // (Only for a project that has collections to load: it imports every package once to see what moved.)
    const loadAliases = fs.existsSync(path.join(configDir, "collections"))
        ? await movedNameAliases(configDir, shimDir, baseAliases, await createSchemaModuleImporter(root, baseAliases), movedSymbolTable())
        : baseAliases;
    const importModule = await createSchemaModuleImporter(root, loadAliases);
    let legacy;
    try {
        legacy = await loadLegacyProject(configDir, importModule);
    } catch (error) {
        report.refusals.push({
            file: error instanceof LegacyLoadError && error.file ? toPosix(path.relative(root, error.file)) : toPosix(path.relative(root, configDir)),
            reason: error instanceof Error ? error.message : String(error)
        });
        return report;
    }
    for (const helper of legacy.helperFiles) {
        report.notes.push({
            file: toPosix(path.relative(root, helper)),
            message: "exports no collection: read as a module the collections import, not as a table. It is copied next to the code that imports it, since config/collections goes; when nothing imports it, a step lists it."
        });
    }

    const tsm: TsMorph = await import("ts-morph");
    const ast = createAstContext(tsm);
    const frontendDir = manifest.frontendRoot ? path.resolve(root, manifest.frontendRoot) : undefined;
    const cmsDir = frontendDir ? path.join(frontendDir, "src", "cms") : undefined;
    const relocator = new Relocator(ast, root, configDir, new Set(legacy.collections.map(entry => entry.file)), {
        backend: path.join(root, "backend", "lib"),
        frontend: cmsDir ? path.join(cmsDir, "lib") : path.join(root, "frontend", "src", "cms", "lib")
    });

    // The AST of every collection file.
    const entries: CollectionEntry[] = legacy.collections.map(({ collection, file }) => {
        const sourceFile = addSourceFile(ast, file, fs.readFileSync(file, "utf8"));
        const site = findCollectionSite(ast, sourceFile);
        return { collection, file, sourceFile, ...(site.node ? { site: site.node } : { siteProblem: site.reason }) };
    });
    // The relative imports the run writes end as the collection files and their index write theirs:
    // `./users.js` for a project built with a plain `tsc` (NodeNext) and run on Node.
    const legacyIndexFile = ["index.ts", "index.js"].map(file => path.join(legacy.collectionsDir, file)).find(file => fs.existsSync(file));
    const specifierStyle = projectSpecifierStyle([
        ...entries.flatMap(entry => writtenSpecifiers(entry.sourceFile)),
        ...(legacyIndexFile ? writtenSpecifiers(addSourceFile(ast, legacyIndexFile, fs.readFileSync(legacyIndexFile, "utf8"))) : [])
    ]);
    const plan: PlanContext = {
        root,
        ast,
        relocator,
        specifierStyle,
        ...(frontendDir ? { frontendDir } : {}),
        files: new Map(),
        refusals: report.refusals,
        notes: report.notes,
        manualSteps: report.manualSteps
    };
    for (const entry of entries) {
        if (!entry.site?.binding) continue;
        for (const [assigned, { statement }] of postDeclarationAssignments(ast, entry.sourceFile, entry.site.binding)) {
            note(plan, entry, `\`${entry.site.binding}.${assigned}\` is assigned after the declaration; the evaluated value is what was carried.`, statement.getStartLineNumber());
        }
    }

    const postgres = entries.filter(entry => isLegacyPostgresCollection(entry.collection));
    const firestore = entries.filter(entry => entry.collection.engine === "firestore");
    for (const entry of entries) {
        if (!postgres.includes(entry) && !firestore.includes(entry)) {
            plan.refusals.push({ file: relativeToRoot(plan, entry.file), collection: entry.collection.slug, reason: `is a ${String(entry.collection.engine)} collection. Only Postgres collections become tables and Firestore ones \`defineFirestoreCollection\`; this engine has no home in the new layout.` });
        }
    }
    if (cmsDir) for (const entry of firestore) relocator.moved.set(entry.file, path.join(cmsDir, path.basename(entry.file)));

    // Enum constants of config/ the collections use: values for the schema, labels for the CMS.
    const split = await findSplitConstants(plan, postgres, importModule, cmsDir);
    plan.splitConstants = split.constants;

    // The tables.
    let lift: LiftResult | undefined;
    // A function storagePath whose keys a template can name: the template for the server, the function for the panel.
    const storageNotes = deriveStoragePaths(plan, postgres);
    try {
        lift = collectionsToTableDefs(postgres.map(entry => entry.collection), legacy.defaultSecurityRules ? { defaultSecurityRules: legacy.defaultSecurityRules } : {});
    } catch (error) {
        if (!isSchemaDefinitionError(error)) throw error;
        for (const problem of error.problems) {
            const entry = postgres.find(candidate => candidate.collection.slug === problem.table);
            plan.refusals.push({
                file: entry ? relativeToRoot(plan, entry.file) : relativeToRoot(plan, legacy.collectionsDir),
                collection: problem.table,
                ...(problem.key !== undefined ? { key: problem.key } : {}),
                reason: problem.message
            });
        }
    }

    const schemaDir = path.join(root, SCHEMA_DIR);
    const outcomes = new Map<string, CollectionOutcome>();
    for (const entry of entries) {
        outcomes.set(entry.collection.slug, { slug: entry.collection.slug, file: relativeToRoot(plan, entry.file), kind: "refused" });
    }
    let customizationModules: { identifier: string; file: string; slug: string }[] = [];
    /** Collection files → the table each became, for repointing the project's imports of them. */
    const tableHomes = new Map<string, TableHome>();
    /** The auth table's module and its collection file: an `auth.collection` naming either is dropped. */
    const authFiles: string[] = [];
    if (lift) {
        lift.notCarried.push(...storageNotes);
        for (const item of lift.notCarried) {
            if (item.kind !== "meaning") continue;
            const entry = postgres.find(candidate => candidate.collection.slug === item.collection);
            report.ruleChanges.push({
                file: entry ? relativeToRoot(plan, entry.file) : relativeToRoot(plan, legacy.collectionsDir),
                collection: item.collection,
                rule: item.field,
                message: item.reason
            });
        }
        const names = nameTables(postgres, lift.tables, schemaDir);
        const order = (legacy.navigationOrder ?? []).map(collection => collection.slug).filter(slug => names.has(slug));
        planBackend(plan, { entries: postgres, lift, schemaDir, order }, names);
        planSplitConstants(plan, split.constants, new Map(postgres.map(entry => [entry.file, names.get(entry.collection.slug)?.file ?? ""])));
        for (const [slug, name] of names) {
            const outcome = outcomes.get(slug);
            if (outcome) {
                outcome.kind = name.kind;
                outcome.backendFile = relativeToRoot(plan, name.file);
            }
        }
        if (cmsDir) {
            const navigation = legacy.navigationOrder ?? [];
            const ordered = [...postgres].sort((a, b) => rank(navigation, a.collection) - rank(navigation, b.collection));
            customizationModules = planCustomizations(plan, ordered, names, lift.notCarried, cmsDir).modules;
            for (const module of customizationModules) {
                const outcome = outcomes.get(module.slug);
                if (outcome) outcome.frontendFile = relativeToRoot(plan, module.file);
            }
        }
        placeCollectionComments(plan, postgres, lift, names, customizationModules);
        for (const entry of postgres) {
            const name = names.get(entry.collection.slug);
            if (!name) continue;
            const cms = customizationModules.find(module => module.slug === entry.collection.slug);
            if (name.kind === "auth-table") authFiles.push(name.file, entry.file);
            tableHomes.set(entry.file, { identifier: name.identifier, file: name.file, ...(cms ? { cms: { identifier: cms.identifier, file: cms.file } } : {}) });
        }
        if (!cmsDir && lift.notCarried.some(item => item.kind === "ui" || item.kind === "browser")) {
            plan.manualSteps.push({
                title: "Presentation not carried",
                detail: "The project has no frontend app (corabase.json declares no static app with `cms`, and there is no frontend/src), so the collections' admin presentation — labels, icons, `admin` blocks — had nowhere to go and was not written. Add a frontend and run the codemod again from the git history if you want it."
            });
        }
    }

    // Firestore collections.
    const external: { identifier: string; file: string }[] = [];
    for (const entry of firestore) {
        if (!cmsDir) {
            plan.refusals.push({ file: relativeToRoot(plan, entry.file), collection: entry.collection.slug, reason: "is a Firestore collection, which lives in the CMS (`defineFirestoreCollection` in frontend/src/cms), and the project has no frontend app." });
            continue;
        }
        const moved = planFirestoreCollection(plan, entry, cmsDir);
        if (!moved) continue;
        external.push(moved);
        const outcome = outcomes.get(entry.collection.slug);
        if (outcome) {
            outcome.kind = "firestore";
            outcome.frontendFile = relativeToRoot(plan, moved.file);
        }
    }
    if (firestore.length > 0 || legacy.builtFirestore.length > 0) {
        note(plan, undefined, "Firestore collections are moved and rewritten in place; they have no SQL, so the SQL check does not cover them.");
    }

    // Firestore collections the project built in modules the loader never read
    // (a subdirectory, a function the app spread into `collections`).
    const builtHomes = new Map<string, string>();
    for (const built of legacy.builtFirestore) {
        const slug = built.collection.slug;
        outcomes.set(slug, { slug, file: relativeToRoot(plan, built.file ?? legacy.collectionsDir), kind: "firestore" });
        if (!cmsDir || !built.file) continue;
        const sourceFile = addSourceFile(ast, built.file, fs.readFileSync(built.file, "utf8"));
        const entry: CollectionEntry = { collection: built.collection, file: built.file, sourceFile };
        // A literal the rewrite cannot read is left to the step below, not refused: the run never read these files before.
        const trial: PlanContext = { ...plan, files: new Map(), refusals: [], notes: [], manualSteps: [] };
        const destination = path.join(cmsDir, path.relative(legacy.collectionsDir, built.file));
        const moved = planFirestoreCollection(trial, entry, cmsDir, destination);
        if (!moved || trial.refusals.length > 0) continue;
        for (const [file, planned] of trial.files) plan.files.set(file, planned);
        plan.notes.push(...trial.notes);
        plan.manualSteps.push(...trial.manualSteps);
        external.push(moved);
        builtHomes.set(slug, moved.file);
        const outcome = outcomes.get(slug);
        if (outcome) outcome.frontendFile = relativeToRoot(plan, moved.file);
    }
    const shape = "`defineFirestoreCollection({ slug, name, fields, … })` from `@corabase/firebase` in frontend/src/cms — `properties` → `fields`, a reference's `path` → `target`, no `engine`, components by value — listed in `externalCollections` and mounted as `<RebaseCMS externalCollections={externalCollections}>`";
    const describeBuilt = (slugs: string[]): string => {
        const converted = slugs.filter(slug => builtHomes.has(slug)).map(slug => `${slug} → ${relativeToRoot(plan, builtHomes.get(slug) ?? "")}`);
        const byHand = slugs.filter(slug => !builtHomes.has(slug));
        return (converted.length > 0 ? ` Converted (in externalCollections): ${converted.join(", ")}.` : "") +
            (byHand.length > 0 ? ` No literal of their own the codemod could rewrite (built per call, or several per file) — write each by hand in the target shape: ${byHand.join(", ")}.` : "") +
            ` Target shape: ${shape}.`;
    };
    for (const builder of legacy.firestoreBuilders) {
        plan.manualSteps.push({
            title: `Mount the Firestore collections ${builder.exportName}() built`,
            detail: `\`${builder.exportName}()\` builds ${builder.slugs.length} Firestore collection(s) at run time; the 0.30 loader never read its module, the app spread the result into \`collections\`, which the panel no longer takes.` +
                describeBuilt(builder.slugs) +
                (builder.changed.length > 0 ? ` It returns changed copies of ${builder.changed.join(", ")} (it adds to or rewrites what their files export at run time): carry that change into the converted collections by hand.` : "") +
                ` Replace the call with \`externalCollections\` from ./cms. Its module tree goes with config/collections; where other code still imports it, it was copied as written (0.30 shape) next to that code — keep only what that code reads.`,
            file: relativeToRoot(plan, builder.file)
        });
    }
    const unbuilt = legacy.builtFirestore.map(built => built.collection.slug).filter(slug => !legacy.firestoreBuilders.some(builder => builder.slugs.includes(slug)));
    if (unbuilt.length > 0) {
        plan.manualSteps.push({
            title: "Mount the Firestore collections of the subdirectories",
            detail: `Files under subdirectories of config/collections export Firestore collections the 0.30 loader never read (the app imported them).${describeBuilt(unbuilt)} Mount \`externalCollections\` from ./cms where the app passed them.`,
            file: relativeToRoot(plan, legacy.collectionsDir)
        });
    }

    // The CMS index and the frontend's wiring.
    if (cmsDir && frontendDir) {
        if (customizationModules.length > 0 || external.length > 0) {
            planFile(plan, path.join(cmsDir, "index.ts"), printCmsIndex(cmsDir, customizationModules, external, plan.specifierStyle), "the CMS index");
        }
        planFrontendWiring(plan, frontendDir, external.length > 0);
    }
    planStaticAppGuards(plan, frontendDir);

    // The legacy index's comments, onto the two indexes.
    const schemaIndex = plan.files.get(path.join(schemaDir, "index.ts"));
    if (legacyIndexFile && schemaIndex) {
        const cmsIndexPath = cmsDir ? path.join(cmsDir, "index.ts") : undefined;
        const cmsIndex = cmsIndexPath ? plan.files.get(cmsIndexPath) : undefined;
        const placed = placeIndexComments(ast, addSourceFile(ast, legacyIndexFile, fs.readFileSync(legacyIndexFile, "utf8")), schemaIndex.content, cmsIndex?.content, root);
        plan.files.set(path.join(schemaDir, "index.ts"), { ...schemaIndex, content: placed.schemaIndex });
        if (cmsIndexPath && cmsIndex && placed.cmsIndex !== undefined) plan.files.set(cmsIndexPath, { ...cmsIndex, content: placed.cmsIndex });
    }

    // The rest of config/.
    const handled = new Set<string>(legacy.collections.map(entry => entry.file));
    for (const name of ["index.ts", "index.js"]) handled.add(path.join(legacy.collectionsDir, name));
    handled.add(path.join(configDir, "index.ts"));
    const backendWanted = ["schema/**/*"];
    /** Corabase's own modules of config/ the run moves to backend/ (removed afterwards). */
    const movedWiring: string[] = [];
    for (const [file, target] of [["resources.ts", "resources.ts"], ["storage.ts", "storage.ts"]] as const) {
        const from = path.join(configDir, file);
        try {
            if (planMove(plan, from, path.join(root, "backend", target), `backend/${target}`)) {
                handled.add(from);
                movedWiring.push(from);
                backendWanted.push(target);
            }
        } catch (error) {
            plan.refusals.push({ file: relativeToRoot(plan, from), reason: error instanceof Error ? error.message : String(error) });
        }
    }
    // `storageAuthorize` exported by config/index.ts from a module of another name
    // (`export { storageAuthorize } from "./storage-authorize"`): 0.30's bundle read
    // it from config/index, 0.31's reads backend/storage only. Without that file the
    // access control is silently dropped on deploy — the boot merely warns.
    const storageTarget = path.join(root, "backend", "storage.ts");
    if (legacy.configIndexExports.includes("storageAuthorize") && !plan.files.has(storageTarget) && !fs.existsSync(storageTarget)) {
        const indexFile = path.join(configDir, "index.ts");
        const source = fs.existsSync(indexFile) ? storageAuthorizeReexport(indexFile, path.dirname(storageTarget)) : undefined;
        if (source) {
            planFile(plan, storageTarget, "// The runtime reads `storageAuthorize` from backend/storage (0.30 read it from config/index.ts).\n" +
                `export { storageAuthorize } from "${source}";\n`, "backend/storage.ts (storageAuthorize, re-exported)");
            backendWanted.push("storage.ts");
        } else {
            plan.manualSteps.push({
                title: "Move storageAuthorize to backend/storage.ts",
                detail: "config/index.ts exports `storageAuthorize`, which the 0.30 runtime read from there. 0.31 reads it from `backend/storage.ts` only: without that module, storage access control is gone on deploy (the boot only warns). Export it from backend/storage.ts.",
                file: relativeToRoot(plan, indexFile)
            });
        }
    }
    const register = path.join(configDir, "generated", "register.ts");
    try {
        if (planMove(plan, register, path.join(root, "backend", "generated", "register.ts"), "backend/generated/register.ts")) {
            handled.add(register);
            movedWiring.push(register);
            backendWanted.push("generated/**/*");
        }
    } catch (error) {
        plan.refusals.push({ file: relativeToRoot(plan, register), reason: error instanceof Error ? error.message : String(error) });
    }
    if (legacy.configIndexExports.includes("callbacks")) {
        plan.manualSteps.push({
            title: "Move the global collection callbacks",
            detail: "config/index.ts exports `callbacks`, which the runtime applied to every collection. Its home is `backend/hooks.ts`, exporting `hooks` (table hooks: `table` replaces `collection`, and `afterRead` / `beforeDelete` / `afterDelete` receive `values` instead of `row`). Move it by hand: the codemod does not rewrite a module it did not read as a collection.",
            file: relativeToRoot(plan, path.join(configDir, "index.ts"))
        });
    }

    for (const constant of split.constants) handled.add(constant.module);
    for (const { module, reason } of split.unsplit) {
        handled.add(module);
        // Advice, not a step: the tables inline the values and the customizations the labels, so nothing breaks if the module stays as it is.
        report.notes.push({
            file: relativeToRoot(plan, module),
            message: `holds enum values the collections used; the tables inline the values and the customizations the labels (it was not split because it ${reason}). If it should stay the one source of those values, split it: the values into backend/lib (\`export const X = [...] as const\`), the labels into frontend/src/cms/lib (\`Record<(typeof X)[number], string>\`), named in the tables and customizations.`
        });
    }

    // Helper modules the moved code imports.
    for (const copy of relocator.helpers.values()) {
        handled.add(copy.from);
        planFile(plan, copy.to, relocator.helperContent(copy), `helper ${relativeToRoot(plan, copy.from)} (${copy.side})`);
        if (copy.side === "backend") backendWanted.push("lib/**/*");
        const content = relocator.helperContent(copy);
        if (copy.side === "backend" && /from\s+["'](react|@(?:corabase|rebasepro)\/(cms|cms-types|app|ui|studio))["']/.test(content)) {
            plan.manualSteps.push({
                title: `Split ${relativeToRoot(plan, copy.from)}`,
                detail: `The backend uses ${relativeToRoot(plan, copy.from)}, which imports an admin-panel package. It was copied to ${relativeToRoot(plan, copy.to)} as written; the backend may not import React or the CMS (\`pnpm check:headless\`): keep only what the backend uses there.`,
                file: relativeToRoot(plan, copy.to)
            });
        }
    }

    // Modules the panel's code imports in place, edited for it (a shared dynamicProps builder's 0.31 return shape).
    for (const module of relocator.keptFrontendModules) {
        if (relocator.keptBackendModules.has(module)) continue;
        const content = relocator.editedSource(module);
        if (content !== fs.readFileSync(module, "utf8")) planFile(plan, module, content, `${relativeToRoot(plan, module)} (dynamicProps return shape)`);
    }

    // The project's own modules backend code imports in place: their collection-model types become table-model aliases.
    for (const module of relocator.keptBackendModules) {
        const content = relocator.keptBackendContent(module);
        if (content !== fs.readFileSync(module, "utf8")) planFile(plan, module, content, `${relativeToRoot(plan, module)} (collection-model types → table-model aliases)`);
    }

    for (const { file, name } of relocator.legacyTypesLeft) {
        plan.manualSteps.push({
            title: `Replace the collection-model type ${name} in ${file}`,
            detail: `A module the backend uses (copied to backend/lib, or kept in config/) \`${name}\` with type arguments; a table-model alias cannot stand for it. Use the table-model type from \`@corabase/server/schema\` (\`TableHooks\`, \`TableBeforeSaveProps\`, \`TableHookProps["context"]\`, …).`
        });
    }

    // config/ minus what Corabase read: the project's own modules, which stay where they are.
    const configLeft = keptConfigModules(plan, configDir, legacy.collectionsDir, movedWiring);
    const configStays = configLeft.length > 0;
    const removed = [legacy.collectionsDir, ...movedWiring];
    const indexFile = path.join(configDir, "index.ts");
    if (configStays) {
        if (fs.existsSync(indexFile)) {
            const rewritten = withoutRebaseReexports(ast, indexFile, legacy.collectionsDir, movedWiring);
            if (rewritten === undefined) removed.push(indexFile);
            else if (rewritten !== fs.readFileSync(indexFile, "utf8")) planFile(plan, indexFile, rewritten, "config/index.ts (re-exports of what moved)");
        }
        report.notes.push({
            file: relativeToRoot(plan, configDir),
            message: `keeps ${configLeft.length} module(s) of the project's own (${configLeft.join(", ")}): 0.31 stops reading ${relativeToRoot(plan, legacy.collectionsDir)}, not ${relativeToRoot(plan, configDir)}/. They stay where they are, importable as before; only what Corabase read is removed.`
        });
    }

    // The project's own imports of what config/ loses: repointed where that is mechanical (see repoint.ts).
    const wiringHomes = new Map<string, string>();
    for (const from of movedWiring) {
        const to = from === path.join(configDir, "generated", "register.ts") ? path.join(root, "backend", "generated", "register.ts") : path.join(root, "backend", path.basename(from));
        wiringHomes.set(from, to);
    }
    for (const [from, to] of relocator.moved) wiringHomes.set(from, to);
    const tableBindings = repointConfigImports(plan, {
        configDir,
        collectionsDir: legacy.collectionsDir,
        tables: tableHomes,
        movedWiring: wiringHomes,
        indexRemoved: !configStays || removed.includes(indexFile)
    }, findConfigImporters(root, configDir, new Set(plan.files.keys()), readPathAliases(root)));
    // Helpers beside the collections the project's own code imports, copied out by the repointing.
    for (const copy of relocator.helpers.values()) {
        if (plan.files.has(copy.to)) continue;
        handled.add(copy.from);
        planFile(plan, copy.to, relocator.helperContent(copy), `helper ${relativeToRoot(plan, copy.from)} (${copy.side})`);
        if (copy.side === "backend") backendWanted.push("lib/**/*");
    }

    planManifest(plan, manifest);
    planWorkspace(plan, configDir, manifest.frontendRoot, configStays);
    planBackendTsconfig(plan, [...new Set(backendWanted)], configStays);

    // Server APIs of the collection model in the project's own code.
    const apiUses = new Map<string, { api: string; replacement: string; lines: number[] }>();
    for (const use of findLegacyApiUses(root, configDir, new Set(plan.files.keys()), options.skipSdkCalls ? new Set() : new Set(["setCollectionCallbacks", "collectionsDir"]))) {
        const key = `${use.file}\0${use.api}`;
        const entry = apiUses.get(key) ?? { api: use.api, replacement: use.replacement, lines: [] };
        entry.lines.push(use.line);
        apiUses.set(key, entry);
    }
    for (const [key, { api, replacement, lines }] of apiUses) {
        const file = key.slice(0, key.indexOf("\0"));
        plan.manualSteps.push({
            title: `Replace ${api} in ${relativeToRoot(plan, file)}`,
            detail: `\`${api}\` (line${lines.length > 1 ? "s" : ""} ${lines.join(", ")}) belongs to the collection model. Use ${replacement}.`,
            file: relativeToRoot(plan, file)
        });
    }

    // The project's own SDK calls and server API uses, renamed (on the files as they are about to be written).
    if (!options.skipSdkCalls) {
        const overrides = new Map([...plan.files].map(([file, { content }]) => [file, content]));
        const sdk = await rewriteSdkCalls(root, {
            overrides,
            // config/collections goes; the project's own modules of config/ are its code like any other.
            skipDirs: [legacy.collectionsDir],
            skipFiles: [...movedWiring, ...(removed.includes(indexFile) ? [indexFile] : [])],
            ...(options.moduleAliases ? { aliases: options.moduleAliases } : {}),
            schemaDir,
            collectionsDir: legacy.collectionsDir,
            authFiles,
            configManifest: path.join(configDir, "package.json")
        });
        for (const [file, content] of sdk.files) {
            const planned = plan.files.get(file);
            plan.files.set(file, { content, role: planned ? `${planned.role}, SDK calls` : `SDK calls (${relativeToRoot(plan, file)})` });
        }
        report.sdk = sdk.report;
        plan.manualSteps.push(...sdk.report.manualSteps);
    }
    // Views, actions, display resolvers and additional fields destructuring `({ entity })`: row-shaped on 0.31.
    if (frontendDir) planRowShapedHands(plan, frontendDir);
    tableUseSteps(plan, tableBindings, file => plan.files.get(file)?.content ?? fs.readFileSync(file, "utf8"));

    // Code that still reads what config/ loses, in a way no import rewrite fixes: names the index stopped exporting, config/collections read as files.
    {
        const indexBefore = fs.existsSync(indexFile) ? fs.readFileSync(indexFile, "utf8") : "";
        const indexAfter = !configStays || removed.includes(indexFile) ? "" : plan.files.get(indexFile)?.content ?? indexBefore;
        const after = exportedNamesOf(indexAfter);
        const lost = new Set([...exportedNamesOf(indexBefore)].filter(name => !after.has(name)));
        plan.manualSteps.push(...findLegacyConfigReads(plan, configDir, legacy.collectionsDir, lost, readPathAliases(root)));
        plan.manualSteps.push(...findDeployReferences(plan, configDir, legacy.collectionsDir, !configStays));
    }

    // Kept modules of config/ that only the collections imported: nothing needs them once the run is written.
    if (configStays) {
        const indexGoes = removed.includes(indexFile);
        const unimported = unimportedConfigModules(plan, configDir, configLeft.map(file => path.join(root, file)),
            [legacy.collectionsDir, ...movedWiring, ...(indexGoes ? [indexFile] : [])], !indexGoes && fs.existsSync(indexFile), readPathAliases(root));
        if (unimported.length > 0) {
            removed.push(...unimported);
            report.notes.push({
                file: relativeToRoot(plan, configDir),
                message: `${unimported.map(file => relativeToRoot(plan, file)).join(", ")}: nothing imports ${unimported.length > 1 ? "these" : "this"} once the migration is written (only the collections did, and their values are in the tables now); ${unimported.length > 1 ? "they are" : "it is"} in the printed git rm line.`
            });
        }
    }

    const unmoved = unmovedConfigFiles(plan, configDir, handled).filter(file => relocator.isInCollections(path.join(root, file)));
    if (unmoved.length > 0) {
        // Nothing the run writes and nothing of the project imports them: only the collections did, and their values are in the tables now.
        report.notes.push({
            file: relativeToRoot(plan, legacy.collectionsDir),
            message: `${unmoved.join(", ")}: nothing needs ${unmoved.length > 1 ? "these" : "this"} after the migration (only the collections imported ${unmoved.length > 1 ? "them" : "it"}, and their values are in the tables now); ${unmoved.length > 1 ? "they go" : "it goes"} with ${relativeToRoot(plan, legacy.collectionsDir)}.`
        });
    }

    const skills = refreshSkillsStep(root);
    if (skills) plan.manualSteps.push(skills);

    // What would be written.
    const files: PlannedFile[] = [];
    for (const [file, { content, role }] of [...plan.files].sort(([a], [b]) => a.localeCompare(b))) {
        const exists = fs.existsSync(file);
        const current = exists ? fs.readFileSync(file, "utf8") : undefined;
        const action: PlannedFile["action"] = !exists ? "create" : current === content ? "unchanged" : "update";
        if (action === "update" && isOwnedOutput(plan, file, cmsDir) && !options.force) {
            plan.refusals.push({ file: relativeToRoot(plan, file), reason: "already exists with other content. The codemod does not overwrite edits: move it aside (or pass --force) and run again." });
        }
        files.push({ path: relativeToRoot(plan, file), content, action, role });
    }
    report.files = files;
    // A collection any refusal names is refused, whatever was planned for it.
    for (const outcome of outcomes.values()) {
        if (report.refusals.some(refusal => refusal.collection === outcome.slug)) {
            outcome.kind = "refused";
            delete outcome.backendFile;
            delete outcome.frontendFile;
        }
    }
    report.collections = [...outcomes.values()];

    const legacyPostgres = postgres.map(entry => entry.collection);
    if (report.refusals.length > 0) {
        report.status = "blocked";
        return report;
    }

    if (options.check) {
        if (!fs.existsSync(schemaDir)) {
            report.refusals.push({ file: toPosix(SCHEMA_DIR), reason: "does not exist: there is no migrated schema to check. Run without --check to migrate." });
            report.status = "blocked";
            return report;
        }
        report.verification = await verifyMigration(legacyPostgres, schemaDir, importModule);
        report.status = report.verification.identical ? "checked" : "failed";
        if (report.status === "checked" && report.ruleChanges.length > 0 && !options.acceptRuleChanges) {
            report.status = "rule-changes";
            return report;
        }
        if (report.verification.identical) report.removeCommand = removeCommand(plan, configStays ? removed : [configDir]);
        return report;
    }
    if (options.dryRun) {
        report.status = "planned";
        return report;
    }

    const pending = files.filter(file => file.action !== "unchanged");
    const journal = new Journal();
    for (const file of pending) journal.write(path.join(root, file.path), file.content);
    // A fresh importer: the one that read config/ cached modules by path.
    const verification = await verifyMigration(legacyPostgres, schemaDir, await createSchemaModuleImporter(root, options.moduleAliases));
    report.verification = verification;
    if (!verification.identical) {
        journal.rollback();
        report.status = "failed";
        return report;
    }
    report.status = pending.length === 0 ? "already-migrated" : "migrated";
    report.removeCommand = removeCommand(plan, configStays ? removed : [configDir]);
    return report;
}

/** Every collection file's comments, into the table and customization files it became (see `comments.ts`). */
function placeCollectionComments(
    plan: PlanContext,
    entries: readonly CollectionEntry[],
    lift: LiftResult,
    names: ReadonlyMap<string, { file: string }>,
    customizations: readonly { file: string; slug: string }[]
): void {
    entries.forEach((entry, index) => {
        const def = lift.tables[index];
        const name = names.get(entry.collection.slug);
        const backend = name ? plan.files.get(name.file) : undefined;
        if (!def || !name || !backend) return;
        const cmsFile = customizations.find(module => module.slug === entry.collection.slug)?.file;
        const cms = cmsFile ? plan.files.get(cmsFile) : undefined;
        const comments = collectComments(plan.ast, entry, def, new Set());
        const fresh = (text: string, content: string): boolean => !content.includes(text);
        const forBackend = comments
            .filter(comment => comment.target.side === "backend" || !cms)
            .map(comment => (comment.target.side === "cms" ? { text: comment.text, target: { side: "backend" as const } } : comment))
            .filter(comment => fresh(comment.text, backend.content));
        const placedBackend = placeComments(backend.content, forBackend);
        plan.files.set(name.file, { ...backend, content: addUnattached(placedBackend.text, placedBackend.leftover, entry.file, plan.root) });
        if (cms && cmsFile) {
            const forCms = comments.filter(comment => comment.target.side === "cms" && fresh(comment.text, cms.content));
            const placedCms = placeComments(cms.content, forCms);
            plan.files.set(cmsFile, { ...cms, content: addUnattached(placedCms.text, placedCms.leftover, entry.file, plan.root) });
        }
    });
}

function rank(order: readonly LegacyCollectionConfig[], collection: LegacyCollectionConfig): number {
    const index = order.findIndex(candidate => candidate.slug === collection.slug);
    return index < 0 ? order.length : index;
}


function removeCommand(plan: PlanContext, paths: readonly string[]): string {
    return `git rm -r ${paths.filter(file => fs.existsSync(file)).map(file => relativeToRoot(plan, file)).join(" ")}`;
}

/**
 * The specifier, relative to `fromDir`, of the module `indexFile` re-exports
 * `storageAuthorize` from (`export { storageAuthorize } from "./storage-authorize.js"`),
 * keeping the specifier's extension style. Undefined when the index defines it
 * itself, renames it, or re-exports it from a package.
 */
function storageAuthorizeReexport(indexFile: string, fromDir: string): string | undefined {
    const text = fs.readFileSync(indexFile, "utf8");
    for (const match of text.matchAll(/export\s*(?:type\s+)?\{([^}]*)\}\s*from\s*["']([^"']+)["']/g)) {
        const names = match[1].split(",").map(name => name.trim());
        const specifier = match[2];
        if (!names.includes("storageAuthorize") || !specifier.startsWith(".")) continue;
        const extension = /\.(m?[jt]sx?)$/.exec(specifier)?.[0] ?? "";
        const stem = path.resolve(path.dirname(indexFile), specifier).replace(/\.(m?[jt]sx?)$/, "");
        const relative = toPosix(path.relative(fromDir, stem));
        return `${relative.startsWith(".") ? relative : `./${relative}`}${extension}`;
    }
    return undefined;
}
