# Gates

Every automated check this repository runs, what it protects, where it runs, and
how to bank its baseline when it has one.

The list is not documentation in the usual sense: `pnpm check:gates-doc` reads
`package.json` and this file together and fails when they disagree, so a gate
added without a row here fails CI, and a row naming a script that no longer
exists fails too. A table nobody checks eventually tells a contributor that a
gate does not exist.

## Naming

Three prefixes, and the prefix says what kind of thing it is:

| Prefix | Means |
|---|---|
| `check:` | Reads the repository and refuses. Fast, hermetic, no network. |
| `verify:` | Exercises something end to end — a build, a self-host, a doc corpus. Slow. |
| `test:` | Runs a test suite. |

`write:` and `fix:` are the other half of a ratchet: they re-record a baseline
rather than checking it, and they are named in the table's last column rather
than being gates of their own.

Three names sit outside it, and `check:gates-doc` holds each as an exact
exception carrying its reason — so a fourth still fails.

- `typecheck` and the root `test` predate the convention and are the two most
  typed commands in the repository. Renaming them rewrites every reference to
  buy nothing.
- **`rls:check` is the one the rule loses to.** It is not renamed to
  `check:rls` because that name is printed on the docs site in six locales, in
  `docs/compatibility.md` and in the audit notes — and the right change for
  those readers is not a different script name. It is to stop pointing them at a
  monorepo script at all and give them `npx @rebasepro/rls-check`, the published
  binary. Renaming first would leave twelve translated pages naming a command
  that no longer exists.

## Running them

```bash
pnpm ci:static      # every gate in the `static` job, in the same order
pnpm run build && \
  pnpm ci:build-gates   # every gate in the `build-gates` job, likewise
pnpm ci:e2e             # every end-to-end suite of the four e2e jobs (after the build)
pnpm ci:e2e --lane vitest   # one job's suites: vitest, cli, selfhost or admin
pnpm check:<name>       # one of them
```

All three take `--list`, which prints their gate or suite names — that is the
machine-readable form of the tables below, and what `check:gates-doc`
compares them against.

`ci:static` skips the two gates needing a tool the repository cannot install
(Docker, Helm) when the tool is missing or does not answer within 20 seconds,
and says which. Under CI it refuses to skip. `ci:build-gates` reads
build output, so it refuses to run at all when no `packages/*/dist` exists —
several of its gates would otherwise find nothing to look at and pass.

`./tooling/scripts/verify-quality.sh` runs the build, the two gate lists, the
unit suites (in the zone CI uses), the harness tests and `ci:e2e`: it is the
pre-PR command, and AGENTS.md says it "runs what CI runs". `check:gates-doc`
holds that sentence to the workflow — a root script `verify.yml` invokes and
the script does not fails it — and fails any recursive test run without
`--no-bail`, because pnpm stops one at the first failing package and the rest
never report.

## The static job

Source-only. No build, no database, no browser. `pnpm ci:static` runs exactly
this list, in this order.

| Script | What it protects | Bank / fix |
|---|---|---|
| `typecheck` | The authoritative type gate: the monorepo and `tsconfig.tests.json`, resolving `@rebasepro/*` to source, so a stale `dist` cannot make it pass. | — |
| `check:core-types` | The core packages with `@rebasepro/cms-types` absent, which the gate above structurally cannot check. | — |
| `check:headless` | The backend never *executes* React or a UI package: every `backend/schema` module (the demo's, the template's and each preset's that `rebase init` copies into a project), the `resources`/`storage`/`hooks` modules beside them, and the kernel and server packages (`types`, `common`, `server` and its `/schema` entry, `server-postgres`, `client`, the review plugin's backend halves), each imported under a rejecting loader hook. | — |
| `check:frontend-backend-imports` | Code under a `frontend/` imports its sibling `backend/` as types only — `import type { posts } from "…/backend/schema/posts"`, which the compiler erases. A value import puts the table, its hooks and the server modules they reach into the browser bundle; this rule replaced the Vite collections plugin that used to strip them. The demo, every example, and the template and preset sources (`check:templates` runs the same rule over each materialised scaffold). | Make it `import type` |
| `check:types-headless` | The type-level counterpart, source half: core sources and manifests, where `@types/react` as a devDependency satisfied the monorepo and no consumer. Specifiers are read with TypeScript's pre-processor, so every module position counts (`import type`, `import("x").T`, `require`, `declare module`) and a string a code generator emits does not. | — |
| `check:browser-deps` | The other direction: a browser-facing package pulling a server framework into `node_modules` through an auto-installed peer, which neither headless guard sees. | — |
| `check:baas-types` | A real BaaS project typechecked with `react` mapped to a stub: a React type reached through an alias. A second program registers a generated `Database` on `Register`: server-side data (`context.data`, `rebase.dataAsAdmin`, a function's or cron's `ctx.rebase`) that stops being typed from it, or an unregistered project's data that stops being untyped. | — |
| `check:ts-expect-error-coverage` | Every file carrying a `@ts-expect-error` is in a tsc program. A directive in a file no program reads is a comment, and the file usually claims the opposite. | Add the file to `tsconfig.tests.json` |
| `check:runtime-image` | Every container image the shipped files name has a workflow that publishes it, and the runtime image's `pg_dump` (`PG_CLIENT_MAJOR`) is at least as new as every Postgres those files run. | — |
| `check:published-schema` | Every shipped `rebase.json` names a `$schema` this repo actually publishes. A moved or renamed schema file 404s, and an editor given a 404 validates nothing and looks fine. | — |
| `check:runtime-deps` | The packages the runtime image promises to supply are installed there, at a compatible version, with their own dependencies and peers. | — |
| `check:chart` | The Helm chart lints, renders its three documented topologies, and every refusal in `_validate.tpl` is still reachable. Needs Helm. | — |
| `check:runtime-image:boots` | The image actually starts, both ways a bundle can arrive, can `pg_dump` the Postgres beside it, and still refuses when given neither. Needs Docker. | — |
| `check:names` | A package rename leaking into a bare string, a `.astro` file, an `.env.example` or a Tailwind `@source` path. | — |
| `check:deps` | Every published package declares what it imports, so it resolves under pnpm's isolated layout and not only under hoisting — and no two of them ask for majors of one dependency that a user cannot install together (chalk 4 and chalk 5 both reached a real install). | — |
| `check:publishable-set` | The release derives its own package set from the workspace instead of enumerating it. | — |
| `check:lint` | ESLint errors (`--quiet`) over `packages/`, `app/`, `tests/` and `tooling/scripts/`, which no pipeline ran at all until one sat on main. `website/`, `examples/` and `tooling/videos/` are ignored, each with its reason and its measured error count in `eslint.config.mjs`. | — |
| `check:hooks` | A ratchet over `exhaustive-deps` warnings: 183 candidate stale closures, and the 184th would have hidden among them. A disable of the rule counts as a finding unless it gives its reason (`// eslint-disable-next-line react-hooks/exhaustive-deps -- why`), so suppressing one is not a way out of the count. | `pnpm check:hooks --update` |
| `check:unused` | A ratchet over values computed and discarded — where the bugs are, not the tidiness. | `pnpm check:unused --update` |
| `check:test-scripts` | Every package declares `test` and `test:watch`. A package without one is not reported as skipped; it is not reported at all. | `KNOWN_WITHOUT_TESTS` in the script |
| `check:tsconfig-entries` | Every `extends`, `files`, `include`, `references` and `paths` entry in a tracked tsconfig names something on disk. tsc accepts an include matching nothing in silence: `pnpm typecheck` stopped reading `tests/e2e` for five weeks after the directory moved. | Point the entry at what moved, or delete it |
| `check:test-types` | A ratchet over type errors in every package's tests, counted per package in one tsc program on `tsconfig.tests.json`'s settings. `typecheck` reads only the test directories with no errors; this stops the rest growing — server's went 165 → 275 in two months, among them fixtures for fields the types do not have. | `pnpm check:test-types --update` |
| `check:casts` | A ratchet over `as any`, `as never` and `as unknown as` in every package — its `src` and, counted apart, its tests — and in `app/` and `examples/`. ESLint enforces `no-explicit-any` in three packages; elsewhere `as never` grew 60 → 74 in a month with nothing counting it. | `pnpm check:casts --update` |
| `check:icon-button-names` | Every `IconButton` in package source has an accessible name: an `aria-label` (translated, in the admin), forwarded props, or a `Tooltip` with a `title` directly around it. The admin had about 60 that a screen reader announced as "button". `packages/firebase` is not read yet (two back buttons). | Name the button |
| `check:auth-sql-tests` | Every module under a package's `src/**/auth/` that issues SQL (drizzle, a `sql` template, `execute`) is imported by a test that builds a real database — PGlite or a `pg` Pool/Client, itself or through a local helper. The MFA counters' only tests mocked drizzle, so a read-then-write rewrite of the 5-guess cap passed them all. | Add a PGlite test that imports the module, as `server-postgres/test/mfa-counters-pglite.test.ts` does |
| `check:test-resolution` | Every jest and vitest config a package's `test*` scripts run maps each `workspace:` dependency with a `src/index.ts` to that source, or to a mock. An unmapped one tests the last build: the CLI e2e passed locally against a `dist` older than the commit it failed on in CI. | Map it: jest `"^@rebasepro/([a-z0-9-]+)$": "<rootDir>/../$1/src/index.ts"`, vitest `workspaceSourceAliases()` as in `packages/cli/vitest.config.ts` |
| `check:control-chars` | A literal NUL in a source file, which makes grep classify it as binary and skip it in silence. | — |
| `check:entry-guards` | No "am I the entry point" check compares `import.meta.url` (a percent-encoded URL, `file:///C:/…` on Windows) with a plain path. The driver CLI's did, so in a project whose path had a space every `rebase db`, `schema` and `doctor` command exited 0 having run nothing. | Use `isProcessEntry(import.meta.url)` in package code, `path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)` in a script |
| `check:legacy-api-paths` | A first-party client (the panel or the SDK) calling an admin surface by the legacy alias `deprecatedAlias` keeps for old callers, and an alias mounted or removed without its "moved … aliased" row in `docs/api-conventions.md`. The panel called `/api/schema-editor` and `/api/logs` and the SDK `/api/cron`, set to break when the aliases are removed. | — |
| `check:doc-links` | Every relative link in `docs/**`, `.agent/**`, `.github/**` and the two root markdown files resolves to a file. 62 of them did not, all off by one directory level. | — |
| `check:doc-examples` | Every table example in the English docs and the agent skills, run with the real builders and handed to `compileTables` — the compiler `db generate`, `db push` and boot run — and every `customizeTable` example run through the real `customizeTable`. A fence can typecheck and still be a schema the compiler refuses: no primary key, `rls: []`, a `belongsTo` bound to a column of the other type, a feature the planner does not support yet. (Its first version did the same for collections: three examples with a panel key at the top level, which typechecked and refused to boot.) | `<!-- doc-examples: fragment -->` above a fence that is genuinely not runnable |
| `check:schema-sample` | The Drizzle and SQL blocks on `architecture/schema-as-code.md` are what the generators emit for the collection shown above them. The hand-written pair had `serial`, `varchar`, `.default(true)` and `.defaultNow()` against a generator that emits none of the four. | `pnpm check:schema-sample --write` |
| `check:bug-classes` | `docs/bug-classes.md`'s class numbers are unique and contiguous. The file is cited by number, and it had two `## 50.` sections. | — |
| `check:audit-coverage` | Every source file under `packages/*/src` belongs to a system in `docs/audits/systems.json`, and no system names a path that matches nothing. That registry is the audit queue — `pnpm audit:queue` ranks systems by what changed since each was last audited — so a directory in no system is code nobody will ever be asked to audit. | Assign the path to its system, or to `unowned` with the reason |
| `check:untranslated` | A ratchet over admin strings written as English literals beside a translation key that already exists. | `pnpm check:untranslated --update` |
| `check:locale-parity` | Every key `en.ts` declares exists in the other six bundles, with a multi-word value that is not byte-identical to English. `check:untranslated` reads the components and was green while 41 keys were missing from every bundle and 189 held the English string. | `SHARED` in the script, for a value that is genuinely the same in every language |
| `check:locale-staleness` | No translation is older than its English. `tooling/scripts/locale-sources.json` records a hash of every key's value in each bundle as of when they last agreed; a key whose `en.ts` value changed while a translation did not fails, naming the bundles. Parity cannot see it: the key exists and is translated, into the old English. Changes that are not stale (all bundles moved, a key added or removed) are written into the record for the same commit. | Update the translation, or `pnpm check:locale-staleness --accept <key>` when it is still right |
| `check:floors` | Every manifest's declared `engines.node` and React peer floor against `.nvmrc` and what the packages actually require. Neither package manager enforces `engines` on its own; `bin/rebase.js`'s floor check and the scaffold's `engineStrict` do, and both read the declaration this keeps honest. | — |
| `check:pnpm-settings` | Every setting `pnpm-workspace.yaml` declares comes back from `pnpm config`, with the value declared, and no `.npmrc` key duplicates one or is dead. pnpm 11 stopped reading `.npmrc` silently, leaving eight settings — the supply-chain release-age floor among them — doing nothing. | — |
| `check:jsdoc-coverage` | Every public member of what a table and its customization are written against — `col.*` and its modifiers, `rel.*`, `json.*`, the column, table and hook options, `customizeTable`'s options — has a doc comment, methods included: for most of them the editor hover is the only explanation anywhere. At most 5% bare, a ceiling that only goes down. | Document the member |
| `check:rebase-props` | The `<Rebase>` props table against `RebaseProps`, and the `<RebaseCMS>` one against `RebaseCMSConfig`, both directions, so a table cannot document ten of twenty-four. | — |
| `check:property-options` | The `customizeTable` reference (`frontend/customize-table.md`) against every option interface the call takes — table-level, per-field and the shapes their keys hold, methods included — so a panel option cannot exist in the type and nowhere else. | — |
| `check:subpath-imports` | Every deep import the docs recommend resolves against that package's `exports` map. | — |
| `check:studio-tools` | The Studio tools table against the `useMemo` in `RebaseStudio.tsx` that declares each tool's slug and drawer group. | — |
| `check:ui-string-paths` | A path named in a UI string points at something the reader's project has: not a file in this repository, and not the `config/` package scaffolds stopped having in 0.31 (`config/collections/` is `backend/schema/` now). | — |
| `check:theme-tokens` | A Tailwind colour utility naming a `--color-*` no `@theme` block defines. Tailwind emits no rule for one, so the class sits in the source looking correct and does nothing: fifteen across five packages, including the CMS list row whose title never changed colour on hover and the calendar whose out-of-month days rendered brighter than the in-month ones in dark mode. | — |
| `check:glued-code` | Prose glued to an inline tag — "or runrebase dev" — which Astro and JSX produce from a newline and no diff shows. | — |
| `check:contributor-setup` | CONTRIBUTING, `app/.env.example` and the compose file agreeing about the local database. | — |
| `check:gates-doc` | This file against `package.json`, and the naming rule above. | Add the row |
| `verify:docs:strict` | Every documented snippet compiles against workspace source, in every locale. A changelog section or upgrade page for a version before a breaking release is held to the API of its version: it may use exactly the names that release removed, as listed in `docs-verify/removed-in-<release>.json` (generated from the banked API-surface diff). | `node tooling/scripts/docs-verify/removed-names.mjs --write` after banking the surface |
| `check:derived-names` | The identifiers this framework writes into a customer's database — columns, constraints, policies, junction tables — which outlive every release after them. | `pnpm write:derived-names` |
| `check:portable-core` | A ratchet on what the request path needs Node for. May shrink, may never grow. | `pnpm check:portable-core --write` |
| `check:schema-fresh` | The checked-in `schema.generated.ts` still describes the schema this release derives. | `rebase db generate`, or `rebase dev` |

## After the build

`build-gates` builds first, then runs only the gates that read what it emitted.
`pnpm ci:build-gates` runs exactly this list, in this order.

| Script | What it protects | Bank / fix |
|---|---|---|
| `check:api-surface` | The public export surface of the runtime-provided packages, as a committed contract. A removed export or a lost member fails; an addition passes and the check writes it into the baseline, so it shows in the diff beside the export — commit it. The stable release banks whatever is left before its bump check; the canary runs `--strict`, which refuses an unbanked addition. | `pnpm write:api-surface` |
| `check:types-headless:dts` | The same guard's declaration half: the built `.d.ts`, where thirteen shipped files began with `import React`. Refuses to run when a core package has no `dist`, rather than scanning nothing and passing. | — |
| `check:dts` | Published `.d.ts` resolve under `nodenext`, where they were silently `any`. | — |
| `check:templates` | Every scaffold `rebase init` writes compiles, once per preset and for `--headless`, laid out as `rebase init` lays it out — tables, resources, storage, functions, and every `customizeTable` against its table — and starts from the invariants a project must have: every table states its `rls`, the frontend imports the backend as types only, a headless scaffold installs no React. | — |
| `check:eject` | An ejected project typechecks against built output. | — |
| `check:examples` | `examples/*` compile against built output, like a real user. | — |
| `check:resource-graphs` | The resource graph a project declares matches what the runtime reads. | — |
| `check:bundle` | The eager-JS budget of the admin bundle, both directions: growth, and a shrink that means the baseline is stale. Also `sdk-minimal`, a one-query client app bundled against the built packages, which fails if `object-hash` or `json-logic-js` are in it. Lane `cli` runs the forbidden-module half (`--dist`) on the admin a scaffold builds, after its `rebase build`. | `pnpm check:bundle --update` |
| `check:docs-imports` | Every identifier the docs import exists in the API-surface baseline. | `pnpm write:api-surface` |
| `check:legacy-rls` | Whether the legacy RLS path is finally removable, so it does not outlive its reason. | — |
| `check:generated` | `llms.txt`, `sitemap.md` and the per-locale changelog mirrors are current. | `pnpm -C website generate-all` |
| `check:llms-coverage` | Every English docs page is *in* those mirrors — the direction the regenerate-and-diff above cannot see. Runs inside `check:generated`. | — |
| `check:package-contents` | What each published tarball actually contains — tests shipped by accident (a build's `.test.d.ts` included), sources shipped on purpose. Reads `dist`, so it runs after the build. | — |
| `test:gates` | The gate scripts' own unit tests. | — |
| `check:stock-bundle` | The stock bundle a new Corabase Cloud project runs before its first deploy (`infra/stock-bundle`): admin panel plus an introspected backend, built with the real `rebase build` and read back by the runtime's manifest reader. The control-plane image builds it, so this catches a stock bundle that no longer builds on the change that broke it. Without vendoring; the image build vendors. | `pnpm build:stock-bundle` |
| `check:config-paths` | Every alias target in every loadable `vite.config.*` exists. Four pointed at nothing: three at a `packages/ui/index.css` that never existed, one at a package deleted from the repo. A dead alias resolves through nothing until a reorder makes it first, and then it is a dev server that will not start. `website/astro.config.mjs` is the known gap — Vite's loader cannot read it. After the build, not in the static job: it loads each config for real, and `app/frontend/vite.config.ts` imports `@rebasepro/app/dist/vitePlugin.js`. | Delete the entry; it is dead, not broken |

## Tests

| Script | What it protects | Bank / fix |
|---|---|---|
| `test:unit` | Every package's unit suite except server-postgres's, serialized (`--workspace-concurrency=1`) and `--no-bail`, so every package reports. CI runs it under `TZ=America/Los_Angeles`: a timezone test that runs in the machine's own zone cannot fail in UTC, the runner's zone, and developer machines are east of Greenwich. A test that needs one zone pins it per file — `tooling/scripts/jest/zone-environment.cjs`. | — |
| `test:unit:postgres` | server-postgres's unit suite, on its own CI runner with two jest workers, each restarted once it holds 1.5 GB: run after every other package's suite in one job, its workers' PGlite and Postgres instances shut the 16 GB runner down for memory (2026-10-13). `pnpm test` still runs both, serialized, for a local run. | — |
| `test:harness` | The agent harness's own tests. | — |
| `test:saas-console` | The Cloud console's suite, run from **this** repository. The console resolves `@rebasepro/*` to this checkout, so a change here can break it — and did: a hook that grew an `i18n` member turned the control plane's CI red for three runs, from a commit made here. Needs `saas/` checked out beside this repo (it is part of this workspace); CI skips the step when it has no credential for that repository. | — |

## End to end

The four e2e jobs each run one lane of `pnpm ci:e2e`
(`tooling/scripts/ci-e2e.mjs`), and `verify-quality.sh` runs all four. Every
suite runs whatever happened to the one before it, nothing is retried (vitest
gets `--retry=0`, Playwright `--fail-on-flaky-tests`), and a lane that needs a
database server starts its own Postgres container. Needs the build and Docker.
The root scripts among them:

| Script | What it protects | Bank / fix |
|---|---|---|
| `check:contributor-setup:live` | CONTRIBUTING, `app/.env.example` and the compose file, executed: compose is started and the documented URL has to reach *that* container, which a native Postgres on the same port silently prevents. Lane `cli`. | `REBASE_DB_PORT` moves the port |
| `verify:selfhost` | A self-hosted deploy, built and booted from the repository. Lane `selfhost`. | — |
| `verify:selfhost:docker` | The same, through the shipped compose file and image. Lane `selfhost`. | — |
| `verify:corpus` | A corpus of bundles still loads under the current runtime contract — and a bundle built before tables (formats 1 and 2, `config/collections`) is refused at manifest read with the codemod named, never booted into a different API. Fails while the corpus has no bootable format-3 backend fixture for the version-skew pass. Lane `selfhost`. | Record a fixture under `tests/fixtures/bundles/` |
| `rls:check` | The database `verify:selfhost` pushed into, against the fifteen RLS checks, with table and policy floors so an empty database cannot pass, and `--strict-baseline` so a baseline entry nothing matches any more fails instead of waiting to accept a regression. Lane `selfhost`. | `tooling/scripts/rls-baseline.json` |

And the suites that are not root scripts:

- lane `vitest`: `pnpm --filter @rebasepro/server-postgres test:e2e` (RLS enforcement, policy agreement, CDC, cron, channels),
  `pnpm --filter @rebasepro/rls-check test:e2e` (each check fires on its trap and on nothing secure),
  `pnpm --filter @rebasepro/cli test:e2e` (the CLI against a real database),
  `pnpm --filter @rebasepro/cli test:integration` (`rebase dev`'s managed PGlite database, RLS enforced on it);
- lane `cli`: `tests/e2e/tests/cli-init-e2e.ts`, `tests/e2e/tests/cli-init-baas-e2e.ts`, `tests/e2e/tests/client-sdk-e2e.ts`;
- lane `admin`: `db push` and the seed into a fresh database, then the Playwright suite (`pnpm e2e`).

## Package scripts

A package's own test-shaped scripts (`test:*`, `typecheck*`, `smoke*`,
`verify*`), other than `test` and `test:watch`, which `pnpm test` runs. Each
has one line saying where it runs, or that nothing does and why;
`check:gates-doc` fails on a script with no line and a line with no script.

- `@rebasepro/server-postgres` `test:e2e` — lane `vitest` of `ci:e2e`.
- `@rebasepro/plugin-review` `test:e2e` — lane `vitest` of `ci:e2e`.
- `@rebasepro/rls-check` `test:e2e` — lane `vitest` of `ci:e2e`.
- `@rebasepro/cli` `test:e2e` — lane `vitest` of `ci:e2e`.
- `@rebasepro/cli` `test:integration` — lane `vitest` of `ci:e2e`.
- `@rebasepro/cli` `typecheck:test` — the same files are in `tsconfig.tests.json`, which `typecheck` (static job) runs.
- `@rebasepro/rls-check` `typecheck` — its `src` is in `tsconfig.typecheck.json`, which `typecheck` (static job) runs.
- `@rebasepro/mcp-apps` `typecheck` — its `src` and `views` are in `tsconfig.typecheck.json` and its `test` in `tsconfig.tests.json`, which `typecheck` (static job) runs.
- `@rebasepro/server-postgres` `smoke:baas` — **runs in no pipeline.** BaaS mode end to end against a Docker Postgres, run by hand as the root `pnpm smoke:baas`.
- `@rebasepro/app` `test:lint` — `check:lint` (static job) lints the same files.
- `@rebasepro/client` `test:lint` — `check:lint` (static job) lints the same files.
- `@rebasepro/cms` `test:lint` — `check:lint` (static job) lints the same files.
- `@rebasepro/cms-types` `test:lint` — `check:lint` (static job) lints the same files.
- `@rebasepro/common` `test:lint` — `check:lint` (static job) lints the same files.
- `@rebasepro/server` `test:lint` — `check:lint` (static job) lints the same files.
- `@rebasepro/server-postgres` `test:lint` — `check:lint` (static job) lints the same files.
- `@rebasepro/types` `test:lint` — `check:lint` (static job) lints the same files.
- `@rebasepro/ui` `test:lint` — `check:lint` (static job) lints the same files.
- `@rebasepro/utils` `test:lint` — `check:lint` (static job) lints the same files.

## Release only

Run by `publish.yml` and `release.sh`, not on a pull request.

| Script | What it protects | Bank / fix |
|---|---|---|
| `check:release-bump` | The bump you asked for matches what `## [Unreleased]` says changed, and the templates this release ships name only what it publishes. | Edit the changelog |
| `check:template-pins` | Both halves of the above, standalone: every `@rebasepro` symbol the templates import, and every `${VAR:?}` the scaffold's compose file requires, exists in the version `rebase init` pins. `check:templates` runs the import half on every PR. An import taken out until a release exports it is listed in `AWAITING_RELEASE`, and the release that exports it refuses until the template has it back. | Fix the template, or bump the version |
| `check:version-pins` | Version numbers written into the docs match the release. Also runs inside `verify:docs`. | `pnpm fix:version-pins` |
| `check:runtime-image:live` | The published image tag actually answers, which the hermetic check deliberately does not ask. | — |
| `check:published-schema:live` | corabase.dev is serving the schema this repo has. Until the website deploys, every editor validates `rebase.json` against the older one — which reports a field the CLI accepts as an error. | `website/scripts/scheduled-publish.sh` |
| `verify:docs` | The non-strict form, for working locally before `verify:docs:strict` gates the PR. | — |
| `test` | Every package's unit suite, serialized and `--no-bail`: `release.sh` runs it before a local publish. CI runs the same suites split in two, `test:unit` and `test:unit:postgres`. | — |
