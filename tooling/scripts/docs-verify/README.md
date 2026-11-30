# Docs API-drift verification

Catches documentation that describes an API the code does not have — the class
of bug where a confidently-written realtime surface (`channel.on("message")`,
`channel.send`, `channel.presence.track`) shipped, was machine-translated into
all six locales, and left readers with a `TypeError` and the impression that the
feature was broken.

Run it:

```bash
pnpm verify:docs                     # both stages, warn-only
node tooling/scripts/verify-docs.mjs --names # fast stage only (~20s, no snippet compile)
node tooling/scripts/verify-docs.mjs --strict # exit 1 on findings
node tooling/scripts/verify-docs.mjs --json  # machine-readable findings
```

It also runs as one gate of `pnpm ci:static`, which is what CI and the local
quality sweep both invoke.

## The two stages

**1. `api-names` — every locale, cheap.** Extracts code fences from all six
locales plus `tooling/rebase-agent-skills/`, then checks three things textually against
the real export surface (resolved with the TypeScript API, so re-exports across
barrels are handled):

- named imports from `@rebasepro/*` are actually exported by that package —
  and if another workspace package exports the name, the report says which;
- subpath imports (`@rebasepro/server/services/webhook-service`) appear in the
  package's `exports` map. These resolve in-repo because
  `tsconfig.typecheck.json` maps `@rebasepro/x/*` to source, but throw
  `ERR_PACKAGE_PATH_NOT_EXPORTED` for anyone who installed from npm — so the
  snippet typechecker cannot see this class at all;
- member access on a receiver with a known SDK type (`channel.x`) exists on
  that type, counting **public** members only.

Stage 1 also carries the checks that are textual rather than type-driven —
deploy build contexts, **version pins** (below), marketing snippets, documented
shell commands, MCP manifests, type names claimed in prose, and the entry point
each page teaches `defineFunction` from (`check-portable-imports.mjs`). That
last one is the class the export surface cannot catch: `@rebasepro/server` and
`@rebasepro/server/functions` both resolve, so a page teaching the root is a
page whose readers silently lose portability.

Stage 1 also holds **fences that declare a real type** to that type
(`check-declared-types.mjs`). A fence that writes `interface CronJobDefinition { … }`
is a declaration, and a declaration always compiles, so the snippet stage
accepts any members it lists. In the 2026-10-24 sweep this was the most common
drift in every slice, with the gate green the whole time. The check takes each
top-level `interface X` / `type X = { … }` in the English docs, skills, READMEs
and agent instructions. When `X` is a type a `@rebasepro/*` package exports, it
compares the members with the real declaration through the stage-1 program. A
member the type does not have is a finding, and so is a `?` that disagrees with
source. A member the doc leaves out is not: showing part of a type is fine,
showing it wrong is not. `no-verify` fences are read too. Run against the tree
before that sweep, it reports six invented or mis-optional members, all real.

Next to it, `check-surface-counts.mjs` reads the pages that say how big the
MCP server and the skills bundle are ("44 tools, in ten groups", "23 skills")
and checks those numbers against `ALL_TOOLS` and `tooling/rebase-agent-skills/skills/`.
The tables are generated; the sentences around them were not, and stayed a
release behind.

Stage 1 also parses **every page's frontmatter** in all six locales
(`check-frontmatter.mjs`) with the js-yaml that Astro loads. Every other stage
reads page bodies, so a `description:` holding an unquoted `: ` (YAML reads it
as a second key) left the gate green while `astro build` refused the page and
corabase.dev could not deploy (2026-11-06, two Spanish pages).

**2. `snippets` — English + skills, deep.** Compiles each fenced ts/js block
against workspace *source* — the English docs, the skills, the example and
package READMEs, and the agent instructions. English only, because the other
five locales are generated from it by `website/scripts/translate_docs.mjs`;
stage 1 is the net for locale-only drift.

## Version pins

Every shipped artifact that names the runtime version reads it from a variable
— the compose template says `rebasepro/server:${REBASE_VERSION}`, the chart
falls back to `.Chart.appVersion`, `main.tf` interpolates `var.runtime_version`
— and `check:runtime-image` holds the chart to `@rebasepro/server`. Prose and
mock terminals have no variable to read, so the versions an author typed by hand
are the only ones that rot, and they rot silently. The self-hosting guide sat on
`rebasepro/server:0.14.1` for three minors, in three places, telling every
reader to deploy a runtime three releases old — and the five machine-translated
locales were a release behind *that*, still on `0.13.0`. Every gate was green.

`check-version-pins.mjs` holds a literal version on a Corabase-owned anchor to
`@rebasepro/server`'s: an image tag, an `@rebasepro/x@1.2.3` pin, a chart
`--version`, a bundle manifest's `builtAgainst`, an `image.tag`, the `rls-check`
banner, a tag of this repository (the Terraform module's `?ref=v…`, a link to a
tagged tree or release). Those name a version *to use*, and no reading of them
makes a past release correct.

To pin a new kind of thing, add an anchor to `ANCHORS` and a case to
`test/version-pins.test.mjs`. The check then fails on it in CI, and the
release's `release-docs.mjs` rewrites it on every bump.

Bare versions are checked only where a reader would copy them — inside a fence,
or on a non-comment line of a code file. Two things are deliberately left alone:

- **Prose and comments**, because that is where the honest history lives.
  "`rebase doctor --policies` catches this, from 0.10.0 on" is a frozen fact
  about a past release, not a pin, and flagging it would mean an allowlist that
  grows every release.
- **Thresholds.** The chart validator's `semverCompare "<=0.16.0"` names where
  URL bundle fetching started existing; bumping it with the release would turn a
  working guard into a no-op. A line carrying a comparison or a directional word
  ("after", "above", "before") is exempt.

The bare rule matches `0.x.y` only, so the reader's *own* versions in the same
examples (`tag: "1.4.0"`, `acme/api:1.4.0`) stay theirs. Anchored patterns keep
working after 1.0; revisit the bare rule then. A line that must show an old
release carries `version-pin: ignore`.

`--write` rewrites the five locales in the same pass as English. It also
carries their `sourceHash` stamps, because the translation-freshness stage
hashes the English page byte for byte: the 0.21.0 bump moved one pin in ten
pages and left all fifty of their translations reading as stale, with nothing
wrong in any of them. A stamp is carried only when the translation was fresh
just before the write *and* received the same substitutions as English (same
versions, same counts). One that was already stale, or whose pins moved
differently, keeps its old stamp and stays a finding; `--write` lists the second
kind.

## What a release does to these checks

Stamping `## [Unreleased]` as a version flips four stages at once. Pins name the
old runtime. "Since" badges for the new version are now wrong. `NOT_NEW`
exemptions (in `not-new.json`) exempt tokens that have left `[Unreleased]`. And
every translation of a page that changed reads as stale. 0.21.0 committed all
four, 57 findings, and nothing saw them until an unrelated push, because the
bump commit is `[skip ci]`.

So the release makes those edits itself. `tooling/scripts/release-docs.mjs` runs
the pin writer, drops every badge naming a released version, prunes `NOT_NEW`,
and carries the stamps of translations that received the same edits. Then the
release runs `verify:docs:strict` on the tree it is about to commit, before npm.
Replayed on the 0.21.0 cut, that is 57 findings down to 1.

The one left is the upgrade guide. It is prose in six languages, so no script
writes it. A release that declares `### Breaking` needs a hop page that names
it, so write that page before the cut under the release's name:
`upgrading/<from>-to-<minor>.mdx`, not `-to-next`. `check-upgrade-coverage`
takes a hop page named for an unreleased version as the destination for
`[Unreleased]`, so main stays green until the cut. If the page is still named
`-to-next` at the cut, the finding says which one to rename. That holds even when
the page's prose names the release: an `[Unreleased]` with no `### Breaking` may
not have a page with sections, and a second `-to-next` page beside the one it goes
to is a finding too.

The other is the notes about the release being left. While a change is
unreleased, its page says what the installed release does instead ("on 0.29 it
answers 500"); the cut makes every such note describe an old release, and
`check-stale-version-notes` refuses them — so the cut stops before npm until
they are gone. They are prose in six languages too: before the cut, delete the
English notes that name the release you are leaving, make the same deletions in
the translations, and re-stamp them. A statement about something an old release
made ("a project scaffolded on 0.24") is not a note and stays.

## What is globbed

`website/`, `tooling/rebase-agent-skills/`, `examples/*/`, `packages/*/README.md`,
the marketing components, the MCP manifests — and the repository's own agent
instructions: `AGENTS.md` and `.agent/workflows/*.md`
(`AGENT_INSTRUCTION_GLOBS` in `extract.mjs`).

The package READMEs joined late, and paid for themselves on the first run:
`@rebasepro/mcp` told two different readers to run `npx rebase-mcp`, which is
this package's *binary* name and an unrelated third party's package on npm.
That is the npm landing page for the server, and the check that catches the
mistake had existed for months — it had just never been pointed at the file.

That was the shell-command check alone. The name, prose-type and snippet stages
followed after 0.21.0 (`PACKAGE_README_GLOBS` in `extract.mjs`), and their first
run reported 27 findings in ten of the twenty-one READMEs — `<Rebase collections
dataSource>`, `buildSnapshotPropertiesFromData`, `RebaseUser`: names renamed or
deleted months before, on the page npm shows for the package.

`check-mcp-tool-tables.mjs` covers the other half of that README. Its eight tool
tables are generated from `ALL_TOOLS` by `pnpm generate:mcp-readme` and diffed
here, because a hand-maintained table of forty tools is a table that says six.
The same block is generated into the agent skill's MCP reference
(`tooling/rebase-agent-skills/skills/rebase-basics/references/mcp-tools.md`),
which listed 20 of 42 tools while it was hand-written. The website's
`ai/mcp-tool-reference.md` stays hand-written (it carries notes between the
tables) and is held to `ALL_TOOLS` by content instead: every registered tool
has a row under its group, each heading's count is its row count, and ⚠ marks
exactly the gated tools. The tool and group counts in the prose of the English
MCP pages (`ai/mcp.md`, `ai/remote-mcp.md`, `ai/index.md`, `compatibility.md`) are checked against
`ALL_TOOLS`, and the remote endpoint's against the server's `mcp-tools.ts`. The
page said 42 tools in nine groups while the server registered 44 in ten, and
this stage could not see it.

That last group was added because the gap was load-bearing. While every checked
surface reported zero findings, the then-untracked `AGENT.md` and
`.agent/workflows/schema-migration.md` went on teaching relations as `target` +
`cardinality` + `direction` on the property — a shape the authored relation type
had replaced with a closed `kind` union, and `direction` had stopped existing
anywhere in `packages/types`. An agent that read them wrote code that did not
compile. A documentation surface nothing globs is a documentation surface that
drifts.

Both are tracked now — the root `AGENTS.md` replaced the gitignored `AGENT.md`,
which CI never saw — so the blocking gate holds all of it.

One wrinkle worth knowing if you extend this: `checkRunScripts` derives a fence's
working directory from the doc's own path, which is right for an example README
and wrong for `.agent/workflows/deployment.md` — its `pnpm run build` means the
monorepo root, not a `package.json` beside the file. `ROOT_CWD_GLOBS` in
`check-doc-commands.mjs` is that exception.

## Why the snippet stage needs accommodations

Docs snippets are fragments, not programs. Three of them, each chosen to keep
the check meaningful rather than to silence it:

1. **Unresolvable imports are stubbed.** Relative paths, `virtual:` ids, and
   deps the monorepo does not carry become ambient `any` modules.
   `@rebasepro/*` is *never* stubbed — that is the surface under test.
   Third-party packages have to be named in `EXTERNAL_PACKAGES`; an
   unresolvable specifier that is not on that list is reported. See
   "Degradation is reported, not absorbed" below.
2. **Free identifiers are discovered by compiling twice.** Pass 1 collects the
   compiler's own "Cannot find name" diagnostics; pass 2 re-runs with a
   synthesized prelude. Using real scope resolution beats reimplementing it. A
   name the SDK exports is auto-imported so it keeps its real type; anything
   else becomes `any`.
3. **The prelude is exactly one line**, so mapping a diagnostic back to
   `doc.md:line` is arithmetic rather than a source map.

`noImplicitAny` and `strictNullChecks` are off: docs elide parameter types and
null guards for readability, neither can express API drift, and leaving them on
buried the diagnostics that can under several hundred that could not.

What survives is the part worth checking — member access and call signatures on
real SDK types.

## Degradation is reported, not absorbed

Every accommodation above trades coverage for the ability to check fragments at
all, and each one fails *quietly*: a stubbed module is `any`, and `any` accepts
everything. So a module that silently drops out of the program does not produce
errors — it produces a clean run over unchecked code.

That is not hypothetical. `react` left the program twice. The second time it
took fifteen generated `@rebasepro/ui` pages with it: their examples called
`React.useState` with no import, which is a `ReferenceError` for anyone who
copies them, and the verifier passed them because `React` was merely an
undeclared name it helpfully stubbed. Three guards now make that loud:

- **Unresolvable bare specifiers** are findings unless listed in
  `EXTERNAL_PACKAGES` (`typecheck-snippets.mjs`). Add a package there when the
  monorepo genuinely should not carry it; the list is the record of what is
  knowingly unchecked. Relative and `virtual:` specifiers stay exempt — they
  are unresolvable by design.
- **Hand-written `paths` targets are checked for existence.** They are absolute
  directories pointing into `node_modules`, and tsc does not complain about a
  mapping that resolves to nothing — it just types the import `any`. A store
  layout change would otherwise silently un-check every snippet using that
  module.
- **A snippet the program never compiled is a finding**, not a skip.

The summary line reports how many third-party modules were stubbed, so the
allowlist's cost stays visible.

## Opting out

For blocks that are deliberately pseudocode (bare type signatures, truncated
JSX, object-literal excerpts), either:

````
```ts no-verify
```
````

or an HTML comment on the line immediately above the fence:

```
<!-- docs-verify: ignore -->
```

Use it when the block is *not meant to compile*. Do not use it to silence a
block that is wrong — that is the bug this exists to find.

A fence that declares one of the *reader's* types, and happens to share a name
with one of ours, takes `<!-- docs-verify: own-type -->` on the line above it.
That marker exempts it from the declared-type check only. `no-verify` does not
exempt it: a fragment that spells out a real type wrongly is still wrong.

## History keeps the names of its version

A changelog section (`## [x.y.z]`, in `CHANGELOG.md` and its docs mirrors) and an
upgrade page (`upgrading/<a>-<b>-to-<c>-<d>.mdx`, which documents `<c>.<d>`)
describe the API of their version and stay as written. When a release removes a
name, those fences are not opted out: they are checked against the API of their
version, by way of `removed-in-<release>.json` — the names that release removed,
generated from the banked API-surface diff (`removed-names.mjs --write`, after
banking) plus a short `reviewed` list of removals the surface cannot see, each
with its reason. A fence for a version before the release may import exactly
those names (from the package that removed them), and a diagnostic about one of
them is not a finding there (`history.mjs`). Any other unknown name still fails
in history, and every fence from the release on is held to today's API.

`node tooling/scripts/docs-verify/removed-names.mjs` fails when the list is
stale against the banked surface (it needs the base tag, so it runs locally);
`test/docs-history.test.mjs` holds the direction a shallow CI checkout can:
nothing on the list is still exported.

## Where it blocks

<!-- gates:start -->
`pnpm ci:static` runs `verify:docs:strict` (`tooling/scripts/ci-static.mjs`), so a
finding fails the build. A stable release runs the same `verify:docs:strict`
on the tree it is about to commit, after its own docs edits and before it
publishes (`publish.yml`, `release.sh`), so a finding there stops the release.

The local quality sweep runs that same command for its static section, so a
local run is strict too — there is no warn-only path left in either.

<!-- gates:end -->

`pnpm verify:docs` without `--strict` is the warn-only form, for working through
findings before the gate above sees them.
