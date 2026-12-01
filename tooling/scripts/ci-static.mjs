/**
 * The `static` job of .github/workflows/verify.yml, as one command.
 *
 * The job used to be twenty-five hand-written YAML steps. That made the list of
 * gates a thing only CI knew: a contributor could not run it, `verify-quality.sh`
 * ran a different and much smaller set, and adding a gate meant editing the
 * workflow. A list that lives in one place and is executable from both sides
 * cannot drift from itself.
 *
 * The per-step rationale that used to sit in the YAML lives in `why` below, and
 * `docs/gates.md` renders the same set as a table. `check:gates-doc` fails when
 * the two disagree.
 *
 *   pnpm ci:static            run everything (skipping what this machine cannot)
 *   pnpm ci:static --list     print the gate list, one script per line
 *
 * Two gates need something the repository cannot install: Docker (the runtime
 * image boot) and Helm (the chart render). On a laptop without them, or where
 * one does not answer within `PROBE_TIMEOUT_MS`, the gate is skipped with a
 * notice saying which. Under CI — where `CI` is set and both are installed by
 * the workflow — a missing prerequisite is a failure, because a gate that
 * silently skips itself in the pipeline is worse than no gate.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";

import { PROBE_TIMEOUT_MS, probeTool } from "./probe-tool.mjs";

const repoRoot = path.resolve(import.meta.dirname, "..", "..");
const inCI = Boolean(process.env.CI);

/** ~4GB: two of these type-check the whole monorepo and OOM at the default. */
const BIG_HEAP = { NODE_OPTIONS: "--max_old_space_size=4096" };

/**
 * Every gate the `static` job runs, in the order it runs them.
 *
 * `run` is a package.json script name; `why` is the rationale that used to be a
 * YAML comment above the step. Keep them together — the comment is the only
 * record of what each gate was added to catch, and a gate nobody can explain is
 * the first one somebody deletes.
 */
const GATES = [
    {
        run: "typecheck",
        env: BIG_HEAP,
        why: `Authoritative type gate. Resolves @corabase/* to SOURCE (not dist), so it
is immune to stale build output, build ordering, and incremental caches —
unlike \`pnpm build\` (esbuild), which strips types WITHOUT checking them.
This is what stops a type regression from silently merging.

It runs two programs: the monorepo, and \`tsconfig.tests.json\` for test
files, which nothing type-checked at all until a deleted type name survived
in a test for an entire refactor.`
    },
    {
        run: "check:core-types",
        env: BIG_HEAP,
        why: `The core packages ALONE, with @corabase/cms-types absent from the program.
The type check above includes cms-types, and a TypeScript augmentation applies
to the whole program — so the \`admin\` field it declares is visible to every core
package there, which makes that gate structurally unable to catch a core package
using it. \`packages/inference\` was writing \`admin.readOnly\`, \`pnpm typecheck\`
said 0 errors, and only a per-package tsc found it.`
    },
    {
        run: "check:headless",
        why: `Proves BaaS mode stays honest: imports every backend/schema module (demo,
template, presets), the backend modules beside them, and every kernel and
server package under a loader hook that rejects React and @corabase UI
packages. Reads source directly, so it needs no build and fails fast.`
    },
    {
        run: "check:frontend-backend-imports",
        why: `The other side of the same line. A frontend may import its backend's tables
as TYPES only (\`import type { posts }\`), which the compiler erases; a value
import ships the table, its hooks and every server module they reach to the
browser, and builds and runs without complaint. Until 0.31 a Vite plugin
stripped the server half of shared collection files; with tables in backend/
and customizations in frontend/ this rule is what replaced it. Over the demo,
the examples and the template/preset sources; check:templates runs the same
function over each materialised scaffold.`
    },
    {
        run: "check:types-headless",
        why: `The type-level counterpart. check:headless proves the backend never
*executes* React and passed for months while 13 shipped .d.ts files began
with \`import React from "react"\` and @types/react was a devDependency
only — so a BaaS install had nothing to resolve them against.

The SOURCE half: core sources and manifests, which need no build. The
declarations that rationale is actually about are \`check:types-headless:dts\`,
in build-gates — it ran here for months, in a job that never builds, so it
scanned an absent dist and printed the same green line either way.`
    },
    {
        run: "check:browser-deps",
        why: `The mirror of check:headless, and the half nothing asked: does the
BROWSER reach the server's dependencies? It did. \`@corabase/types\`
declared a hono peer for one \`import type\` in an adapter a browser can
never call, and npm 7+ and pnpm 8+ auto-install peers — so every app that
ran \`npm install @corabase/client\` got a 2.8 MB server framework in its
node_modules, its lockfile and its security scanners.

It has run in no pipeline since it was written. A gate in package.json
and in no job is a gate that does not exist, which is why docs/gates.md
and check:gates-doc now exist too.`
    },
    {
        run: "check:baas-types",
        env: BIG_HEAP,
        why: `And the end-to-end proof: a real BaaS project (server + driver + client,
a collection file, SDK calls) typechecked with \`react\` mapped to a stub
that stands in for its absence. Catches a React type reached through an
alias, which a text scan cannot see.`
    },
    {
        run: "check:ts-expect-error-coverage",
        why: `A \`@ts-expect-error\` is a test written in the type system, and \`tsc\` is
the only thing that runs it. Jest and vitest strip types without checking
them, so in a file no program reads the directive is a comment — and the
file usually says the opposite in its own docblock:
\`packages/server/test/auth-config-types.test.ts\` opened with "the real value
is that tsc validates the @ts-expect-error annotations" and was in neither
program. Ten directives across eight files were in that state; adding them
found four that had gone stale, one written a line above the error it meant
to suppress, and three assertions that were tuple-index errors.

It also holds the include list in \`tsconfig.tests.json\`, which is otherwise
a hand-maintained ratchet nothing stops you from shortening to make
\`pnpm typecheck\` green.`
    },
    {
        run: "check:runtime-image",
        why: `The scaffold hands every new project a compose file naming a container
image. 0.13.0 shipped with that image published nowhere, so the first
command in the file failed with "repository does not exist" — and nothing
noticed, because \`verify-selfhost.mts\` deliberately covers everything about
self-hosting EXCEPT the container and the tag. Hermetic: it asserts an
automatically-triggered workflow publishes the image, not that the registry
currently answers. The live probe belongs to the release, and runs there.`
    },
    {
        run: "check:published-schema",
        why: `Every corabase.json we ship opens with a $schema pointing at corabase.dev, and
that file reaches the live site only when the WEBSITE is deployed. So a new
manifest field can pass every gate here and still be a red squiggle in VS
Code — which is what \`cms\` did: against the older published schema the
demo's \`"cms": "/"\` knocked out the static branch of what was then a bare
oneOf, and editors reported \`Value should be one of: "backend"\`, naming a
key the file does not have. Hermetic: it asserts the URL maps to a file this
repo publishes,
because a 404 makes an editor validate NOTHING and look fine. Whether the
site is currently serving it is \`--live\`, and belongs to the release.`
    },
    {
        run: "check:runtime-deps",
        why: `The image promises to supply @corabase/common, /utils and friends so a
bundle does not vendor them. Nothing checked those copies could actually
load: three of their dependencies were missing from the image's npm
install, and the first one surfaced only when a project was promoted to
the managed runtime and could not read a single collection.

It also reads required PEERS and version RANGES, because "missing" has
three shapes and only one of them is absence: the image installed
nodemailer ^6.9.0 against a declared ^9.0.0 — present, three majors
behind, and lazily imported, so it would have failed on some tenant's
first outgoing email rather than at boot.`
    },
    {
        run: "check:chart",
        needs: "helm",
        why: `The chart shipped with no coverage of any kind, and its failure mode is
a cluster that comes up looking right: nineteen refusals in
\`_validate.tpl\` guard topologies that produce no runtime error, and not
one of them was ever reached. This lints, renders the three documented
topologies and asserts every refusal is still reachable.

CI installs Helm v4.2.4 — the version the docs claim the chart is rendered
against. A guide that names a version CI does not use is a guide making a
promise nobody checks.`
    },
    {
        run: "check:runtime-image:boots",
        needs: "docker",
        why: `The gate every other one could not be. \`check:chart\` reads a rendered
manifest, \`check:runtime-image\` reads tags — and a manifest that is
entirely correct still produced a container that refused to start,
because an image ENV and an entrypoint guard defeated it from inside.
Nothing had ever executed infra/docker/entrypoint.mjs or booted the image;
\`bundle.mode=url\` shipped dead and stayed dead as a result. This builds
the image and starts it against a real Postgres, both ways a bundle can
arrive, and checks it still refuses when given neither.`
    },
    {
        run: "check:names",
        why: `Renames leak where a codemod cannot see them: a bare name in an array,
a .astro file, an extensionless .env.example, a Tailwind @source path.`
    },
    {
        run: "check:deps",
        why: `An undeclared import resolves here and under npm/yarn hoisting, and
fails under pnpm's isolated layout — so it type-checks, builds and tests
green, then breaks on first import for an installing user.
\`@corabase/firebase\` shipped that way with seven \`@firebase/*\` imports.`
    },
    {
        run: "check:publishable-set",
        why: `The release must not enumerate its own contents. \`publish.yml\` named its
publishable packages as literal paths; one of those directories moved on
2026-08-24, pnpm matched nothing, exited 0, and @corabase/agent-skills
silently fell out of four releases — while the CLI, which depends on it
as \`workspace:*\`, baked the stale version into its published manifest.
Every check in the pipeline asked whether the packages it FOUND were
right; none asked whether it had found them all.`
    },
    {
        run: "check:lint",
        why: `Nothing in any pipeline ran ESLint. \`verify-quality.sh\` does, but that was
a script a human chooses to run, so a lint error could sit on main
indefinitely — and one was: a \`no-control-regex\` error in
packages/rls-check. \`--quiet\` (errors only) matches what that script
treats as a hard failure; warnings stay advisory.`
    },
    {
        run: "check:hooks",
        why: `The 184th stale closure, which the 183 already there would hide.

\`exhaustive-deps\` cannot be an error — adding the missing dependency is
as often the bug as the fix — so it is a warning, and \`eslint --quiet\`
above does not print warnings at all. That left 183 candidate stale
closures accumulating where nobody would see a new one arrive.

This pins them in tooling/scripts/hooks-baseline.json and fails on anything new.
It also fails when a finding is FIXED, asking for the baseline to be
banked — otherwise the file slowly describes a codebase that no longer
exists, which is the same lie as a stale gate.`
    },
    {
        run: "check:unused",
        why: `\`@typescript-eslint/no-unused-vars\` reports at \`warn\`, and every lint
script runs eslint with \`--quiet\`, which prints errors only — so the rule
has been firing into nothing. This ratchets the half that means work was
computed and discarded, which is where the bugs are: a kanban board's
search term and a plugin's error view were both sitting in that list,
read into a variable and then used nowhere.`
    },
    {
        run: "check:test-scripts",
        why: `\`pnpm -r test\` walks the packages that define a \`test\` script, so one
without it is not reported as skipped — it is not reported at all.
\`packages/firebase\` has five tests, written against a declared
\`@jest/globals\`, that have never executed in any pipeline.`
    },
    {
        run: "check:tsconfig-entries",
        why: `TypeScript accepts an \`include\` that matches nothing and says nothing. When
\`e2e/\` moved to \`tests/e2e/\` the commit updated tsconfig.typecheck.json's
\`exclude\` and not its \`include\`, and for five weeks \`pnpm typecheck\` read
none of the e2e drivers — the ones that import \`packages/client\` source
directly. A \`paths\` target that is not there is just as quiet: \`hono\` was
mapped to a \`node_modules/hono\` the isolated install never creates. Every
tracked tsconfig's extends, files, include, references and paths entry has to
name something on disk.`
    },
    {
        run: "check:test-types",
        why: `\`typecheck\` reads only the test directories that have no errors left; the
rest carried debt nothing counted. In two months server's tests went from 165
type errors to 275 and cli's from 11 to 23, and among them were fixtures
describing shapes the types do not have (83 \`relationName\`s on a relation
property, 42 \`idField\`s on a collection), where the test and the code agree
on a fiction. Every package's tests are typechecked in one program (about half
a minute) and the error count per package is pinned in
tooling/scripts/test-types-baseline.json: growth fails, an unbanked shrink fails.`
    },
    {
        run: "check:casts",
        why: `"Never convert to any, and never cast structurally around a type" is enforced
by ESLint in three packages. Everywhere else it drifted: over September, in
non-test source, \`as never\` went 60 → 74 and \`as any\` 12 → 16. The counts
of \`as any\`, \`as never\` and \`as unknown as\` are pinned in
tooling/scripts/casts-baseline.json, per package for its source and again for
its tests, and per app and example; growth fails, and so does a shrink that
was not banked, so a cleanup's room is not spent by the next cast.`
    },
    {
        run: "check:icon-button-names",
        why: `An icon-only button with no name is announced as "button". The admin had
about 60 of them — the table row's menu, a list's remove button, the
collection editor's delete icons — after the kit's tooltip learned to name the
ones it wraps. Every IconButton in package source carries an aria-label (a
translated one in the admin), forwards its props, or sits directly in a
Tooltip with a title; any other site fails, by file and line.`
    },
    {
        run: "check:auth-sql-tests",
        why: `The MFA challenge cap and the code-replay guard each rest on one SQL
statement, and for months their only tests mocked drizzle-orm or drove the
routes over a JavaScript fake: a read-then-write rewrite of either counter
passed every test. Every module under a package's src/**/auth/ that issues SQL
must be imported by a test that builds a real database (PGlite, or a pg Pool or
Client), itself or through a local helper.`
    },
    {
        run: "check:test-resolution",
        why: `A workspace package's \`exports\` point at \`dist\`, so a jest or vitest config
with no source mapping tests the last BUILD of its dependencies. CI builds
first and never notices; locally and in a worktree a change to packages/types
plus a CLI test checked a stale build, and the CLI e2e passed locally against a
\`dist\` from before the commit it was failing on in CI. Every test runner a
package's \`test*\` scripts run must map each \`workspace:\` dependency that
has a \`src/index.ts\` to that source (or to a deliberate mock).`
    },
    {
        run: "check:control-chars",
        why: `A literal NUL inside a sentinel string in \`packages/client/src/collection.ts\`
made grep and ripgrep classify the file as binary and skip it in silence:
418 lines of the client's core collection API returned nothing for every
search anyone ran, and an empty result reads exactly like "no matches".`
    },
    {
        run: "check:entry-guards",
        why: `The driver CLI ran its command only when its module URL equalled "file://"
plus argv[1] — a percent-encoded URL against a plain path. In a project under a
directory with a space in its name, \`cora db push | generate | migrate\`,
\`rebase schema\` and \`cora doctor\` exited 0 having run nothing, and on
Windows they never ran.`
    },
    {
        run: "check:legacy-api-paths",
        why: `The shipped panel called three admin surfaces by the legacy aliases the
server keeps for old callers — \`/api/schema-editor\`, \`/api/logs\`, and the
SDK's \`/api/cron\` — drawing Deprecation headers on every page load, and set
to break the day the aliases are removed as documented.`
    },
    {
        run: "check:floors",
        why: `Six manifests said Node 20, four said 20.10, one said 20, seven said
nothing, the dogfood app said 18 and five translated quickstarts told
readers 18+ — while .nvmrc, which is what everyone installs, said
22.22.0. Neither manager enforces \`engines\` on its own (pnpm installs a
\`>=99.0.0\` project and exits 0), so what makes the number load-bearing is
\`bin/rebase.js\`'s own floor check and the scaffold's \`engineStrict\` —
both of which read the declaration this gate keeps honest. The React peer
floor decayed the same way.`
    },
    {
        run: "check:pnpm-settings",
        why: `pnpm 11 stopped reading its settings from \`.npmrc\` and said nothing. Eight
were dead at once, including the three-day \`minimum-release-age\` floor whose
own comment explains what it bounds — so the tree resolved with pnpm's
defaults, in the isolated node_modules layout despite \`node-linker=hoisted\`,
with no supply-chain window at all. This asks pnpm rather than reading the
file: every setting declared in pnpm-workspace.yaml must come back from
\`pnpm config\`, with the value declared.`
    },
    {
        run: "check:jsdoc-coverage",
        why: `The property and relation types are authored by hand, and for most of
their fields the ONLY explanation anywhere is an editor's hover. A third
of them had none, which is how \`readOnly\` and \`disabled\` came to be used
interchangeably — they are not the same thing, and nothing said so.
Since 0.31 the hand-authored surface is the table builder (\`col.*\`, \`rel.*\`,
\`json.*\`, the column/table/hook options) and \`customizeTable\`, and a builder's
explanation is on its methods, so methods count.`
    },
    {
        run: "check:corabase-props",
        why: `The \`<Corabase>\` props table documented ten of twenty-four props, and two
of the ten were declared on CorabaseProps and never read by Corabase.tsx. A
hand-written table drifts the moment a prop is added. \`<CorabaseCMS>\` has its own
table since 0.31 (\`CorabaseCMSConfig\`), held the same way.`
    },
    {
        run: "check:property-options",
        why: `The properties page listed 30 of the 36 keys the \`Admin*Options\`
interfaces declare, and four of the six it missed — \`locale\`,
\`minimumFractionDigits\`, \`maximumFractionDigits\`, \`notation\` — were in
no English page at all. The sibling of check:corabase-props, same reason.
Since 0.31 those options are what \`customizeTable\` takes, so it reads that
call's option interfaces against the customization reference.`
    },
    {
        run: "check:subpath-imports",
        why: `Two places recommended \`@corabase/studio/components/SQLEditor/SQLEditor\`
as a deep import. That package exports \`.\` and nothing else, so following
the advice fails with ERR_PACKAGE_PATH_NOT_EXPORTED and there is nothing
the reader can configure to fix it.`
    },
    {
        run: "check:studio-tools",
        why: `The Studio docs table names each tool's slug and drawer group, which are
facts about one useMemo in CorabaseStudio.tsx. cron-jobs.md sent readers to
an "Automation" section that has never existed.`
    },
    {
        run: "check:ui-string-paths",
        why: `The backups pane said "See docs/backups.md" — a path in this repository,
not in the reader's project, so following it finds nothing and there is
no way to discover where the page actually is.`
    },
    {
        run: "check:doc-links",
        why: `A relative link is resolved against the directory of the file it is
written in, and nothing checked that the result was a file. 62 links under
\`docs/plans/\` and \`docs/audits/\` wrote \`../packages/…\` from one level too
deep, so every one of them resolved to \`docs/packages/…\` and pointed at
nothing — a reader following a citation to a 404 with nothing to search
for. \`docs/README.md\` names this exact hazard ("70 of them moved the last
time this was reorganised") and naming it was all anyone had done.

Scope is the markdown a contributor reads — docs, .agent, .github, the two
root files. The website's pages are \`verify:docs\`, which knows its routing
and its locales.`
    },
    {
        run: "check:doc-examples",
        why: `A collection example can compile and refuse to boot. \`admin\` arrived in
0.11 and the panel's keys moved into it, but \`widget\`, \`defaultFilter\`,
\`sort\`, \`entityActions\` and the rest are still real names one level down,
so a fence writing one at the top of a collection typechecks, reads well,
and makes \`assertCollectionConfigs\` exit. Three were live, next to an
\`overrides: EntityOverrides\` row naming a type that never existed. This
runs the examples and hands the objects to the boot-time validator.

Since 0.31 the examples are tables: a fence can typecheck and still be a
schema \`compileTables\` refuses (no primary key, \`rls: []\`, a bound key of
the wrong type). The fences run with the real builders and go through
compileTables, the compiler every door that reads backend/schema runs;
customizeTable runs for real.`
    },
    {
        run: "check:schema-sample",
        why: `The Schema-as-Code page's worked example was hand-written once and never
re-read: \`serial("id")\`, \`varchar\`, \`.default(true)\`, \`.defaultNow()\` and
a \`CREATE TABLE products\` with a SERIAL key — against generators that emit
\`text("id").primaryKey()\`, \`text\`, no column default, a timestamptz and
\`"public"."products"\`. The page most likely to be read by somebody deciding
whether to adopt this described a different system. The blocks are now
generated: \`pnpm check:schema-sample --write\`.`
    },
    {
        run: "check:bug-classes",
        why: `docs/bug-classes.md is cited by number — "class 4 in its purest form" —
and it had two \`## 50.\` sections, added months apart, one of which referred
to the other as class 49. A duplicate heading breaks no link and fails no
test, so nothing said so. This holds uniqueness and contiguity: a gap means
an entry was deleted, and a deleted class is a sweep nobody runs again.`
    },
    {
        run: "check:audit-coverage",
        why: `Every source file under packages/*/src belongs to a system in
docs/audits/systems.json, and every path a system names still matches a file.
Audits used to happen when someone thought to ask, scoped to what they asked
about, and each one found what the sweeps before it had walked past. The queue
(\`pnpm audit:queue\`) ranks systems by what changed since their last audit;
this keeps the queue complete — a new directory fails here until it is
assigned, so new code enters the queue the day it lands.`
    },
    {
        run: "check:untranslated",
        why: `The admin ships seven non-English locales and 200-odd strings that have
a translation key are also written out as English literals, where no
translation reaches them. Found by looking at the running panel: a
product card with a missing image said "File not found", and
\`file_not_found\` is translated seven ways.`
    },
    {
        run: "check:locale-parity",
        why: `The other half of check:untranslated, and the half that was actually
broken. 244 Studio strings were turned into keys, the keys were added to
every locale file holding the English value, and check:untranslated stayed
green because nothing in the components was wrong. Español showed "No API
keys yet" and a reset-password dialog in English apart from "Cancelar".
41 keys were missing outright, which i18next renders as the key.`
    },
    {
        run: "check:locale-staleness",
        why: `The half neither of the others can see: a key whose English was
rewritten while the six translations kept saying what the old English said.
Every bundle has the key and every value is translated, so parity is green.
tooling/scripts/locale-sources.json records each value's hash as of when the
bundles last agreed, so an English change without its translations fails.`
    },
    {
        run: "check:theme-tokens",
        why: `Tailwind v4 builds colour utilities from the \`--color-*\` entries in @theme.
Ask for one that is not there and it does not warn, does not fall back and
does not fail the build — it emits no rule, and the element keeps whatever
it inherited. Fifteen were shipping across five packages: the CMS list
row's title never changed colour on hover, the selected row in
CollectionListView was indistinguishable from its neighbours, and the
calendar's out-of-month days rendered BRIGHTER than the in-month ones in
dark mode, because the dark half of the pair generated nothing. None of it
shows in a diff, a type error or a test — only in grepping the built
stylesheet for a utility and finding it absent.`
    },
    {
        run: "check:glued-code",
        why: `Astro and JSX drop the newline between a word and an adjacent tag rather
than collapsing it to a space, so a paragraph broken across two source
lines at that boundary renders "or runrebase dev". Invisible in the
source and in the diff; seven instances were shipping across three
marketing pages, all found by measuring the rendered gap between two
boxes rather than by reading.`
    },
    {
        run: "check:contributor-setup",
        why: `CONTRIBUTING's Getting Started is three files making claims about each
other — the steps, app/.env.example, and the compose file that starts the
database. They disagreed on the username, the password and the SSL mode,
and no step created the .env at all, so \`db:push\` silently pushed to a
different database than the one the previous step had started.`
    },
    {
        run: "check:gates-doc",
        why: `docs/gates.md is the map of this list, and a map that is allowed to go
stale is worse than none: it tells a contributor a gate does not exist.
This fails when a gate script has no row, when a row names a script that
is gone, and when a name breaks the \`check:\` / \`verify:\` / \`test:\` rule.`
    },
    {
        run: "verify:docs:strict",
        why: `The docs verifier existed but ran in no pipeline at all, and defaulted to
exit 0, so documented APIs could drift from the source indefinitely — and
had: a wiring example that could not compile and a \`userManagement\` prop
that does not exist. The baseline is clean now, so it runs \`--strict\`.`
    },
    {
        run: "check:derived-names",
        why: `Column names, constraint names, policy names, junction tables: the
identifiers this framework DERIVES and writes into a customer's database,
where they then outlive every release that follows. 0.13 improved the
foreign-key derivation and every aged database in the field disagreed with
the code the moment it upgraded. Runs before the build on purpose — it
reads source (TSX_TSCONFIG_PATH maps @corabase/* onto src), so a stale
dist cannot make it pass.`
    },
    {
        run: "check:portable-core",
        why: `What the request path depends on Node for. A ratchet, not a wall: the
baseline may shrink and may never grow, so a branch that puts a new
\`node:crypto\` or a new Node-only package in front of every request has
to say so here rather than a year from now, inside a runtime port.`
    },
    {
        run: "check:schema-fresh",
        why: `The checked-in \`schema.generated.ts\` can stop describing the schema
without anybody editing anything — a library upgrade moves a derived
foreign-key name, the collections watcher never fires, and boot-ensure
renames the column while relation validation refuses to start on the
stale module. It can also go stale the ordinary way: a collection added,
the generator not re-run. \`cora dev\` runs the first check with \`--fix\`
on a developer's machine; nothing ran either against this repository,
whose generated schema is also what the self-host acceptance gate builds
its bundle from — and which broke every deploy once already.

Reads source, like the step above, so a stale dist cannot make it pass.`
    }
];

export { GATES };

if (process.argv.includes("--list")) {
    for (const gate of GATES) console.log(gate.run);
    process.exit(0);
}

const bold = (s) => `[1m${s}[0m`;
const dim = (s) => `[2m${s}[0m`;
const red = (s) => `[31m${s}[0m`;
const green = (s) => `[32m${s}[0m`;
const yellow = (s) => `[33m${s}[0m`;

const failed = [];
const skipped = [];
const started = Date.now();

for (const gate of GATES) {
    if (gate.needs) {
        // Said before asking, so a slow answer is attributed to the tool rather
        // than read as the previous gate still running.
        console.log(`\n${dim(`· ${gate.run} needs ${gate.needs}; asking it (up to ${PROBE_TIMEOUT_MS / 1000}s)`)}`);
        const tool = probeTool(gate.needs);
        if (!tool.ok) {
            if (inCI) {
                console.error(red(`✗ ${gate.run} needs ${gate.needs}: ${tool.reason}.`));
                console.error(dim(`  CI installs it; a pipeline that skips a gate is not running it.`));
                failed.push(gate.run);
                continue;
            }
            console.log(yellow(`⊘ ${gate.run} — skipped: ${tool.reason}.`));
            skipped.push(gate.run);
            continue;
        }
    }

    console.log(`\n${bold(`━━━ ${gate.run} ━━━`)}`);
    const result = spawnSync("pnpm", ["run", gate.run], {
        cwd: repoRoot,
        stdio: "inherit",
        env: { ...process.env, ...(gate.env ?? {}) }
    });
    if (result.status !== 0) {
        failed.push(gate.run);
        // Print the rationale on failure only: it is the fastest answer to
        // "what is this gate even for", and nobody reads it when it passes.
        console.error(dim(`\n${gate.why.split("\n").map((line) => `  ${line}`).join("\n")}\n`));
    }
}

const minutes = ((Date.now() - started) / 60000).toFixed(1);
console.log("");
if (failed.length === 0) {
    const note = skipped.length ? ` (${skipped.length} skipped: ${skipped.join(", ")})` : "";
    console.log(green(`✓ ci:static — ${GATES.length - skipped.length} gate(s) passed in ${minutes}m${note}`));
    process.exit(0);
}
console.error(red(`✗ ci:static — ${failed.length} of ${GATES.length} gate(s) failed in ${minutes}m:`));
for (const name of failed) console.error(red(`    pnpm run ${name}`));
process.exit(1);
