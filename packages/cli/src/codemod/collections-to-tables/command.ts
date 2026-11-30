/**
 * `corabase migrate collections-to-tables [dir]`: the command a project on the
 * `config/collections` layout runs to move to `backend/schema` (+
 * `frontend/src/cms`). The runtime and every CLI command refuse the old layout
 * with this command in the message (`LEGACY_LAYOUT_REMEDY`).
 *
 * Prints the plan and the outcome for a person, or one JSON document
 * (`--json`) for a script or an agent. Exits 1 when the run was refused, the
 * SQL check failed, or `--check` found rules that change meaning without
 * `--accept-rule-changes`.
 */
import fs from "node:fs";
import path from "node:path";
import chalk from "chalk";

import { gitState, migrateCollectionsToTables } from "./migrate";
import { rewriteSdkCalls, type SdkRewriteReport } from "./sdk-calls";
import type { ManualStep, MigrationReport, Note } from "./types";

/** The help page. */
export function printCollectionsToTablesHelp(): void {
    console.log(`
${chalk.bold("corabase migrate collections-to-tables")} — move a project from config/collections to backend/schema

${chalk.bold("Usage")}
  corabase migrate collections-to-tables [dir] [options]

  ${chalk.gray("dir")}   The project root (where corabase.json and config/ are). Default: the current directory.

${chalk.bold("What it writes")}
  backend/schema/<table>.ts      defineTable / defineAuthTable / defineView, one per collection
  backend/schema/index.ts        every table, and defaultRls when config/collections had defaultSecurityRules
  frontend/src/cms/<table>.tsx   customizeTable(...), only for a collection whose presentation was not the default
  frontend/src/cms/<name>.ts     defineFirestoreCollection(...), for engine: "firestore" collections
  backend/resources.ts, backend/storage.ts, backend/generated/register.ts   from their config/ counterparts
  corabase.json, package.json, pnpm-workspace.yaml, backend/tsconfig.json     without the config package

${chalk.bold("When to use it")}
  Once, on a project every other command refuses with "still on the collections layout".
  Commit first: the run refuses a dirty git tree, so what it changes is one reviewable diff.

${chalk.bold("Options")}
  --dry-run   Print the plan (files, refusals, manual steps) and write nothing. Start here.
  --check     On a project already migrated, before deleting config/: prove backend/schema still
              renders the same SQL as config/collections. Writes nothing; exits 1 with the diff if not.
              After the git rm line (config/collections gone, backend/schema there) it reports
              "already migrated" and exits 0.
  --json      One JSON document on stdout: files, refusals, notes, manual steps, the SQL check
  --force     Run on a dirty git tree, and replace output files that hold something else
              (an earlier run's output you edited). Without it, both are refused and nothing is written.
  --skip-sdk-calls  Leave the project's own code as it is; run corabase migrate sdk-calls later
  --accept-rule-changes  With --check: the rules listed under "Review before deploying" were reviewed.
              Without it, --check exits 1 while any rule changes meaning.

${chalk.bold("Manual steps")}
  What the codemod cannot carry exactly is not guessed at: it is printed at the end as a numbered
  list of manual steps, each with the file it is about and, where there is one, the code to paste —
  mounting the customizations in <RebaseCMS tableCustomizations>, a module of config/ it did not
  read, an import of config/ to repoint, regenerating the SDK, refreshing the agent skills.
  The migration is done when the list is done and config/ is removed (the run prints the git rm line).

${chalk.bold("Safety")}
  Every run evaluates config/collections as the server did, converts it, writes the result
  and reads it back through the new pipeline: the generated SQL (DDL, policies, search, vector,
  triggers, views, the Drizzle schema) must be byte-identical, or every file is put back.
  A construct the codemod cannot carry exactly is refused with its file and line, and nothing
  is written. config/ itself is never deleted: the run prints the git rm line to run.

  That check compiles both sides with this release's compiler, so it proves the files were
  converted faithfully, not that a rule still MEANS what it did. Two things cover that:
  ${chalk.bold("Review before deploying")} — printed last — lists every security rule whose policy now grants
  something different (e.g. a bare access: "authenticated", which granted nothing before and
  admits every signed-in caller now). And against the project's database, after migrating:
    corabase db push --dry-run     expect "No changes: the database already matches these tables."
    corabase doctor --policies     expect no policy drift
  Any policy difference either lists is a change in who can access what.
`);
}

function printReport(report: MigrationReport): void {
    const tables = report.collections.filter(outcome => outcome.kind === "table" || outcome.kind === "auth-table" || outcome.kind === "view");
    const firestore = report.collections.filter(outcome => outcome.kind === "firestore");
    const customized = report.collections.filter(outcome => outcome.frontendFile !== undefined && outcome.kind !== "firestore");
    const refused = report.collections.filter(outcome => outcome.kind === "refused");
    const firestoreByHand = firestore.filter(outcome => outcome.frontendFile === undefined).length;
    console.log("");
    console.log(chalk.bold(`corabase migrate collections-to-tables — ${report.projectRoot}`));
    console.log("");
    if (report.collections.length > 0) {
        console.log(`  ${report.collections.length} collection(s): ${tables.length} table(s), ${firestore.length} Firestore${firestoreByHand > 0 ? ` (${firestoreByHand} to write by hand, see the steps)` : ""}, ${refused.length} refused; ${customized.length} customization file(s)`);
    }
    if (report.files.length > 0) {
        const changed = report.files.filter(file => file.action !== "unchanged");
        console.log("");
        console.log(chalk.bold(`  Files${report.status === "planned" || report.status === "blocked" ? " (planned)" : ""}: ${changed.length} to write, ${report.files.length - changed.length} unchanged`));
        for (const file of changed) console.log(`    ${file.action === "create" ? chalk.green("create") : chalk.yellow("update")} ${file.path}`);
    }
    if (report.refusals.length > 0) {
        console.log("");
        console.log(chalk.red.bold(`  Refused (${report.refusals.length}) — nothing was written:`));
        for (const refusal of report.refusals) {
            const where = `${refusal.file}${refusal.line !== undefined ? `:${refusal.line}` : ""}`;
            const what = [refusal.collection, refusal.key].filter(Boolean).join(".");
            console.log(`    ${chalk.red("✗")} ${where}${what ? ` (${what})` : ""}`);
            console.log(`      ${refusal.reason}`);
        }
    }
    if (report.notes.length > 0) {
        const notes = groupNotes(report.notes);
        console.log("");
        console.log(chalk.bold(`  Notes (${report.notes.length}${notes.length < report.notes.length ? `, ${notes.length} kinds` : ""}):`));
        for (const line of notes) console.log(`    ${chalk.gray("·")} ${line}`);
    }
    if (report.manualSteps.length > 0) {
        const steps = groupSteps(report.manualSteps);
        console.log("");
        console.log(chalk.bold(`  Manual steps (${steps.length}${steps.length < report.manualSteps.length ? `, grouped from ${report.manualSteps.length}; --json lists each` : ""}):`));
        steps.forEach((step, index) => {
            console.log(`    ${index + 1}. ${chalk.bold(step.title)}${step.file ? chalk.gray(` (${step.file})`) : ""}`);
            console.log(`       ${step.detail}`);
            if (step.snippet) for (const line of step.snippet.split("\n")) console.log(chalk.cyan(`         ${line}`));
        });
    }
    if (report.sdk) printSdkSection(report.sdk);
    const verification = report.verification;
    if (verification) {
        console.log("");
        if (verification.error) {
            console.log(chalk.red(`  ✗ SQL check could not run: ${verification.error}`));
        } else if (verification.identical) {
            console.log(chalk.green(`  ✓ SQL check: ${verification.compared} outputs byte-identical (DDL, policies, search, vector, triggers, views, Drizzle schema, boot plans)`));
        } else {
            console.log(chalk.red(`  ✗ SQL check: ${verification.differences.length} of ${verification.compared} outputs differ${report.status === "failed" ? " — every file was put back" : ""}`));
            for (const difference of verification.differences) {
                console.log(chalk.bold(`    ${difference.output}`));
                for (const line of difference.diff.split("\n")) console.log(`      ${line}`);
            }
        }
    }
    console.log("");
    switch (report.status) {
        case "migrated":
            console.log(chalk.green("  Migrated. Review the diff and do the manual steps. Remove the legacy files before running generate-sdk, db push, doctor or verify (they refuse a project that still has config/collections):"));
            break;
        case "already-migrated":
            console.log(chalk.green(report.verification
                ? "  Already migrated: every file holds what the codemod would write, and the SQL matches. Remove the legacy files:"
                : "  Already migrated: config/collections is gone and backend/schema is in place. Nothing to check or remove."));
            break;
        case "checked":
            console.log(chalk.green("  The migrated schema matches config/collections. Remove the legacy files:"));
            break;
        case "planned":
            console.log("  Dry run: nothing was written. Run without --dry-run to migrate (the SQL check runs then).");
            break;
        default:
            break;
    }
    if (report.status === "rule-changes") {
        console.log(chalk.red("  The migrated schema matches config/collections, but rules change meaning (below). Review them, then run"));
        console.log(chalk.red("  --check again with --accept-rule-changes."));
    }
    if (report.removeCommand) console.log(chalk.cyan(`    ${report.removeCommand}`));
    if (report.status === "migrated" || report.status === "already-migrated" || report.status === "checked" || report.status === "rule-changes") {
        console.log("");
        console.log("  The SQL check proves the files were converted faithfully, not what the rules mean. Before deploying,");
        console.log("  against the project's database:");
        console.log(chalk.cyan("    corabase db push --dry-run") + chalk.gray("   expect \"No changes: the database already matches these tables.\""));
        console.log(chalk.cyan("    corabase doctor --policies") + chalk.gray("   expect no policy drift"));
        console.log("  Any policy difference either lists is a change in who can access what.");
    }
    printRuleChanges(report);
    console.log("");
}

/**
 * Manual steps for a person: steps that say the same thing (the same detail,
 * no snippet) about several fields or files — "Check fields.X.dynamicProps"
 * once per field — printed once, listing what they are about. `--json` keeps
 * every step.
 */
/** Kinds of step that come once per relation or file, with details of their own: printed as one step of each kind. */
const STEP_FAMILIES: readonly { pattern: RegExp; title: string }[] = [
    { pattern: /^Relation renamed in /, title: "Relations renamed" },
    { pattern: /^Update the importers of /, title: "Exports that moved to backend/schema" },
    { pattern: /^Check the uses of the tables /, title: "Imports of collections that are tables now" },
    { pattern: /^Repoint the imports of /, title: "Imports of config/collections to repoint" }
];

export function groupSteps(steps: readonly ManualStep[]): ManualStep[] {
    const out: ManualStep[] = [];
    const groups = new Map<string, ManualStep[]>();
    const families = new Map<string, ManualStep[]>();
    for (const step of steps) {
        if (step.snippet) {
            out.push(step);
            continue;
        }
        const family = STEP_FAMILIES.find(candidate => candidate.pattern.test(step.title));
        if (family) {
            const members = families.get(family.title);
            if (members) members.push(step);
            else {
                families.set(family.title, [step]);
                out.push(step);
            }
            continue;
        }
        const group = groups.get(step.detail);
        if (group) group.push(step);
        else {
            const fresh = [step];
            groups.set(step.detail, fresh);
            out.push(step);
        }
    }
    return out.map(step => {
        const family = step.snippet ? undefined : STEP_FAMILIES.find(candidate => candidate.pattern.test(step.title));
        if (family) {
            const members = families.get(family.title) ?? [step];
            if (members.length === 1) return step;
            return { title: `${family.title} (${members.length})`, detail: members.map(member => `${member.file ?? member.title}: ${member.detail}`).join(" | ") };
        }
        const group = step.snippet ? undefined : groups.get(step.detail);
        if (!group || group.length === 1) return step;
        const about = group.map(member => `${member.title}${member.file ? ` (${member.file})` : ""}`);
        return { title: `${group.length} steps that say the same`, detail: `${step.detail} — ${about.join("; ")}` };
    });
}

/** Notes for a person: the same remark about several keys (`properties.id.isId is not carried: …`) printed once with the keys. */
export function groupNotes(notes: readonly Note[]): string[] {
    const groups = new Map<string, string[]>();
    for (const item of notes) {
        const where = item.file ? `${item.file}${item.line !== undefined ? `:${item.line}` : ""}` : "";
        const keyed = /^([\w$]+(?:\.[\w$]+|\[\])*\.[\w$]+) (.+)$/.exec(item.message);
        const key = keyed ? keyed[2] : item.message;
        const label = keyed ? `${where} ${keyed[1]}`.trim() : where;
        groups.set(key, [...(groups.get(key) ?? []), label]);
    }
    return [...groups].map(([message, labels]) => labels.length === 1
        ? `${labels[0] ? `${labels[0]} ` : ""}${message}`
        : `${labels.length}× ${message} — ${labels.join(", ")}`);
}

/** The rules that change meaning: last, so they cannot scroll away. */
function printRuleChanges(report: MigrationReport): void {
    if (report.ruleChanges.length === 0) return;
    console.log("");
    console.log(chalk.red.bold(`  ⚠ Review before deploying: these rules change meaning (${report.ruleChanges.length})`));
    console.log(chalk.red("    Each is carried as written and keeps its policy name, but the policy now grants something different."));
    for (const change of report.ruleChanges) {
        console.log(`    ${chalk.red("!")} ${change.file} (${change.collection} ${change.rule})`);
        console.log(`      ${change.message}`);
    }
}

/**
 * Run the command.
 *
 * @param flags the parsed flags
 * @param dir the project directory, as typed
 * @param moduleAliases specifiers mapped to files for evaluating the project (the in-repo entry points `@corabase/*` at source)
 */
export async function runCollectionsToTables(
    flags: { check?: boolean; dryRun?: boolean; json?: boolean; force?: boolean; skipSdkCalls?: boolean; acceptRuleChanges?: boolean },
    dir: string | undefined,
    moduleAliases?: Record<string, string>
): Promise<MigrationReport> {
    const projectRoot = path.resolve(dir ?? process.cwd());
    const report = await migrateCollectionsToTables({
        projectRoot,
        ...(flags.check ? { check: true } : {}),
        ...(flags.dryRun ? { dryRun: true } : {}),
        ...(flags.force ? { force: true } : {}),
        ...(flags.skipSdkCalls ? { skipSdkCalls: true } : {}),
        ...(flags.acceptRuleChanges ? { acceptRuleChanges: true } : {}),
        ...(moduleAliases ? { moduleAliases } : {})
    });
    if (flags.json) console.log(JSON.stringify(report, null, 2));
    else printReport(report);
    if (report.status === "blocked" || report.status === "failed" || report.status === "rule-changes") process.exitCode = 1;
    return report;
}

/** The SDK-call rewrite's part of a report. */
function printSdkSection(sdk: SdkRewriteReport): void {
    const total = Object.values(sdk.counts).reduce((sum, count) => sum + (count ?? 0), 0);
    console.log("");
    console.log(chalk.bold(`  SDK calls: ${total} rewrite(s) in ${sdk.files.length} file(s)${sdk.typeAware ? " (receivers checked by type where a program could be built)" : ""}`));
    for (const [rule, count] of Object.entries(sdk.counts)) console.log(`    ${rule}: ${count}`);
    if (sdk.dependencies.length > 0) {
        console.log(chalk.bold(`  Dependencies added (${sdk.dependencies.length}) — imports moved to these packages; run your package manager's install:`));
        for (const added of sdk.dependencies) console.log(`    ${added.file}: ${chalk.green(`"${added.name}": "${added.version}"`)}`);
    }
    if (sdk.byName.length > 0) {
        console.log(chalk.yellow(`  Rewritten by name — review (${sdk.byName.length}): no type says "SDK" (untyped, \`any\`, a structural type of your own, a test double), so the slot's name (\`dataAsAdmin\`, \`data\` with a literal table) decided. A \`.collection(\` left on the data surface is a TypeError on 0.31 that no type check reports:`));
        for (const entry of sdk.byName) console.log(`    ${entry.file}:${entry.line} ${chalk.gray(entry.code)}`);
    }
    if (sdk.left.length > 0) {
        console.log(chalk.yellow(`  Left unchanged (${sdk.left.length}) — check each:`));
        for (const left of sdk.left) console.log(`    ${left.file}:${left.line} ${chalk.gray(left.code)} — ${left.reason}`);
    }
}

/** The help page of `corabase migrate sdk-calls`. */
export function printSdkCallsHelp(): void {
    console.log(`
${chalk.bold("corabase migrate sdk-calls")} — rewrite a project's own code for the SDK rename

${chalk.bold("Usage")}
  corabase migrate sdk-calls [dir] [--dry-run] [--json] [--force]

  Part of ${chalk.cyan("corabase migrate collections-to-tables")}; run it alone on a project already migrated.
  data.collection("x") → data.table("x") on the SDK data surface, createRebaseClient options,
  generated type names, batch operations, error codes, offline options, typed accessors,
  setCollectionCallbacks → setTableHooks (hook props adapted), storageAuthorize data, and the
  rule keys: existsIn({ collection: X }) and membership: { collection: X } → table: X.
  A .collection( call whose receiver is not the SDK is left as written and listed. Where no type
  says "SDK" (untyped, any, a structural type of the project's own), a receiver ending in
  .dataAsAdmin, or in .data with a literal table name, is rewritten and listed for review — as are
  test doubles a data/dataAsAdmin slot holds ({ dataAsAdmin: { collection: … } }) and, in test
  files, source-text assertions (collection("x") in a string or regex).
  Generated SDK files are not rewritten: run corabase generate-sdk.

  Imports of names 0.31 moved to another package (the admin-panel helpers and types that left
  @corabase/types and @corabase/common for @corabase/cms-types, the migration lift now in
  @corabase/common/migrate) are moved to it — merged into an import the file has, import type,
  inline type and as aliases kept — and renamed exports (reviewSecurityRules → reviewRls,
  assertUploadWithinPropertyLimits → assertUploadWithinColumnLimits, …) are renamed with their
  references. A package an import now names is added to that workspace package's dependencies,
  at the range of its other @corabase packages.

${chalk.bold("When to use it")}
  On a project already migrated (or migrated with --skip-sdk-calls), and again after pulling in
  code written against the old names. A second run on rewritten code changes nothing.

${chalk.bold("Options")}
  --dry-run   Print what would change; write nothing
  --json      One JSON document on stdout
  --force     Run on a dirty (or absent) git tree. Without it the run refuses, so its edits stay one diff.

${chalk.bold("Manual steps")}
  What it cannot rewrite safely is printed after the counts as a numbered list, each with the file,
  the line and what to write instead: a boot option it cannot prove, a generated SDK file, an export
  that was removed or now means something else, a namespace import, export * or dynamic import that
  uses a moved name, an option, variable, route or MCP tool name whose meaning changed, an old CLI
  flag in a package.json script. Each points at its section of the upgrade guide.
`);
}

/**
 * Run \`corabase migrate sdk-calls\`.
 *
 * @param dir the project directory, as typed
 * @param aliases specifiers mapped to files, for the type checker (in-repo runs)
 */
export async function runSdkCalls(flags: { dryRun?: boolean; json?: boolean; force?: boolean }, dir: string | undefined, aliases?: Record<string, string>): Promise<SdkRewriteReport | undefined> {
    const root = path.resolve(dir ?? process.cwd());
    if (!flags.dryRun && !flags.force) {
        const state = gitState(root);
        if (!state.clean) {
            if (flags.json) console.log(JSON.stringify({ error: { message: state.reason, code: "dirty_tree" } }, null, 2));
            else console.error(chalk.red(`✗ ${state.reason}`));
            process.exitCode = 1;
            return undefined;
        }
    }
    const legacyConfig = path.join(root, "config", "collections");
    const { files, report } = await rewriteSdkCalls(root, { skipDirs: [legacyConfig], ...(aliases ? { aliases } : {}) });
    if (!flags.dryRun) for (const [file, content] of files) fs.writeFileSync(file, content);
    if (flags.json) {
        console.log(JSON.stringify({ status: flags.dryRun ? "planned" : files.size > 0 ? "rewritten" : "nothing-to-do", ...report }, null, 2));
    } else {
        console.log(chalk.bold(`\ncorabase migrate sdk-calls — ${root}`));
        printSdkSection(report);
        const steps = groupSteps(report.manualSteps);
        if (steps.length > 0) console.log(chalk.bold(`\n  Manual steps (${steps.length}):`));
        steps.forEach((step, index) => {
            console.log(`    ${index + 1}. ${chalk.bold(step.title)}${step.file ? chalk.gray(` (${step.file})`) : ""}`);
            console.log(`       ${step.detail}`);
            if (step.snippet) for (const line of step.snippet.split("\n")) console.log(chalk.cyan(`         ${line}`));
        });
        console.log(flags.dryRun ? "\n  Dry run: nothing was written.\n" : files.size > 0 ? "\n  Rewritten. Review the diff, then run your type check.\n" : "\n  Nothing to rewrite.\n");
    }
    return report;
}
