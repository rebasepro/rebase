---
slug: docs/compatibility
title: Compatibility
description: What Corabase promises across versions and what it does not — the six versioned contracts, how each one fails, and what may still change in a minor.
---

What Corabase promises across versions, and what it does not.

This is the document to read before changing anything a deployed project or a
running Corabase Cloud tenant already depends on. It is also the honest answer to
"if I build on Corabase today, what breaks under me later?"

## What "beta" means here

Corabase is in public beta. Most projects use that word to mean "anything may
break", which tells a reader nothing they can plan around, so here is the line
this project actually draws:

> **The API you write against can change in a minor, with a changelog entry.
> Your data cannot break quietly.**

The first half is ordinary `0.x` behaviour and is described below. The second
half is the part worth checking, because it is a claim about mechanisms rather
than intentions: the versioned contracts in the next section are each stamped
into an artifact or a database, each is checked at boot or at intake, and each
**fails loudly and specifically** rather than degrading. A schema push that
would drop a column is refused by a destructive gate
(`packages/server-postgres/test/e2e/db-push-safety.test.ts`), and the upgrade
path itself is a test: `upgrade-e2e.test.ts` restores databases as older
releases left them, runs the current migration path over each one, and asserts
the rows survive — not merely that the boot did.

What beta does mean: features are still missing, some subsystems are newer than
others, and the shape of a rough edge is that something is absent or awkward,
not that it silently corrupts something. Which subsystems are which is published
and dated rather than left to be discovered — the table below is that
publication.

## Readiness by subsystem

**Last revised 14 September 2026, against 0.21.0.** Re-read it at each minor; a
rating that has not moved in three releases is either settled or forgotten, and
this note is here so the difference gets checked.

The three ratings mean:

- **Stable** — the shape is settled and covered by a gate in CI. It can still
  gain features; it will not be redesigned under you inside 0.x, and a change to
  it that would break you is announced in the changelog.
- **Beta** — it works and is used in production, and something about it is known
  to be rough: a limit you can reach, an edge that is awkward, a design decision
  not yet made. The rough part is named in the notes, because "beta" on its own
  tells you nothing you can plan around.
- **Experimental** — shipped so it can be used and reported on. Expect to hit
  the parts nobody has.

| Subsystem | Rating | What the rating rests on |
|---|---|---|
| REST API + generated SDK | Stable | The wire contract is versioned and gated; `client-sdk-e2e` drives register → sign-in → RLS-scoped reads → refresh → storage → realtime end to end |
| Auth — email/password, OAuth, OIDC, magic link, one-time code | Stable | Twelve OAuth providers ship. The auth schema is a versioned contract, stamped and checked at boot |
| Auth — MFA (TOTP) | Beta | Enrolment, verification and recovery work and are tested. Key rotation is implemented for the encryption key; there is no admin surface for resetting a locked-out user's factor |
| Row-level security | Stable | The wedge of the product. `pnpm rls:check` audits a live database against fifteen checks, and the RLS e2e suite runs on every push |
| Storage | Stable | Local, S3 and GCS. Default-deny in production since 0.17.0, and the scaffold ships an authorize hook |
| Realtime | **Beta** | Every frame is a read under its subscriber's own RLS scope. Sockets of one user on one list share that read, and a list filtered on a column of the row (`where owner == me`) is only asked when a write can reach it: 5,000 users each watching their own rows cost **one** read per write, ~305 ms to deliver (measured, `tooling/scripts/bench-realtime-fanout.mts`). The limit is a list that RLS alone narrows: one read per distinct user per write, so 5,000 users on the same unfiltered list is 5,000 reads and ~2.6 s for the fan-out to finish. Correct at any scale; filter on the column the policy reads to stay at one read |
| Vector search (pgvector) | Beta | Every vector column gets an HNSW index for cosine distance by default, tunable per column through `col.vector({ dimensions, index })` (method, distances, build parameters) or turned off, which leaves an exact scan. pgvector cannot index a column wider than 2,000 dimensions, so those are left unindexed and scan |
| Offline sync | Beta | Mutations carry idempotency keys the server honours, and the data-loss defects found in the July audit are fixed. The conflict model is last-write-wins with no per-field merge |
| Entity history | Stable | Snapshot-based, gated by its own suite |
| Functions and crons | Stable | The portable entry point (`@corabase/server/functions`) is a versioned contract with its own API-surface section |
| MCP server + agent skills | Beta | `@corabase/mcp` runs over stdio: fifty-three tools, bearer auth per project, destructive tools refuse non-local targets unless opted in. Since 0.21 the server can also mount a remote `/mcp` endpoint — OAuth 2.1, seventeen data tools (the four for saved apps experimental), every call under the signed-in person's own RLS — off unless `CORABASE_MCP_ENABLED=true`, and Postgres only |
| Studio (SQL, schema, RLS, API explorer) | Beta | Used daily against real projects. Branching is present in the OSS package and deliberately not exposed in Corabase Cloud, because moving a running deployment onto a branch has no story yet |
| CMS + admin panel | Beta | Complete for CRUD, relations, storage fields and roles. **The data table has no grid semantics** — no `role`, no `aria-rowindex`, `tabIndex` stripped — so keyboard and screen-reader users cannot operate the main view. No drafts, no per-locale content, no block rich-text |
| PGlite managed dev database | Beta | Zero-setup `cora dev` with no Docker. One session at a time, so requests serialize and concurrency cannot be reproduced against it; Atlas-backed commands (`db push`, `generate`, `migrate`) plan against a throwaway second PGlite started for the command; `db branch` does not work there and says so |
| Helm chart | Beta | Renders the split-process topology and is published to the OCI registry at each release. The default remains a single container |
| `@corabase/firebase` | Experimental | Firestore as a source the admin panel reads directly, beside the backend's tables: `defineFirestoreCollection` in `frontend/src/cms`, passed as `externalCollections`. No RLS, no SQL surface; the Postgres feature set does not carry over. The Firestore driver ignores `or(...)`/`and(...)` filter groups, so a query that uses one reads every row its plain filters allow |
| Corabase Cloud | **Private beta** | Live, running real tenants, opened in batches. Not self-serve |

Two entries above are the honest cost of publishing this table at all: the
realtime fan-out for lists narrowed only by RLS and the data table's
accessibility are open limits, not roadmap items, and both are listed rather
than left for a reader to discover.

This table is what exists. What does not yet is on the
[roadmap](https://corabase.dev/roadmap), one entry per GitHub issue, with the
subset required for 1.0 marked.

## The 0.x promise

Corabase is `0.x`. This section is written to hold for every 0.x release rather
than for one of them, so it does not go stale on each cut. **Breaking changes to
the authored TypeScript API are still allowed in a minor**, and the changelog is
where they are announced. What is
*not* allowed to break silently is the set of versioned contracts below: each
one is stamped into an artifact or a database, each is checked at boot or at
intake, and each fails **loudly and specifically** rather than degrading.

That distinction is the whole promise. A renamed export costs you a compile
error and five minutes. A bundle that boots against the wrong runtime and serves
subtly wrong data costs you an incident, and the contracts exist so that the
second category cannot happen quietly.

Corabase Cloud consumes exactly these contracts and nothing else. Anything not
listed here is an implementation detail the platform does not depend on.

### Version badges and canaries

The docs are published from `main`, so a page can describe something no stable
release has yet. A *Since* badge names the first stable release that carries it,
and the text beside it says what the release before does.

A canary is a build of `main` numbered as the release it is heading for:
`0.25.0-canary.g<commit>` is `main` at that commit, after 0.24.0 and before
0.25.0, and `cora upgrade --to canary` installs the newest one. It carries
everything that had reached `main` when it was built, so a badge naming its
version applies to you, and the note about the release before describes the stable release you came from.

## The versioned contracts
<span class="since-badge" data-since="0.42">Since 0.42</span>

The values below are read from source; treat the file references as the truth
and this table as the map.

```bash
grep -rn "BUNDLE_FORMAT_VERSION =\|RUNTIME_CONTRACT_VERSION =" packages/types/src/types/project_manifest.ts
grep -n "AUTH_SCHEMA_VERSION =" packages/server-postgres/src/auth/schema-version.ts
```

| # | Contract | Declared in | Checked in | Compatibility direction |
|---|---|---|---|---|
| 1 | `corabase` range in `corabase.json` | the user's project | CLI at build | project states which runtimes it accepts |
| 2 | `BUNDLE_FORMAT_VERSION` | `packages/types/src/types/project_manifest.ts` | `packages/server/src/boot/bundle.ts` | **backward compatible** where the layout allows — format 3 refuses formats 1 and 2 |
| 3 | `RUNTIME_CONTRACT_VERSION` | same file | same file | **exact match, both directions** |
| 4 | `AUTH_SCHEMA_VERSION` | `packages/server-postgres/src/auth/schema-version.ts` | at boot, against `corabase.schema_meta` | **forward only** — new runtime migrates old databases |
| 5 | `manifest.schemaVersion` | emitted by `cora build` | sent by the SDK as `x-corabase-schema` when configured | advisory — identifies which schema a client was built against |
| 6 | Derived database identifiers | `contracts/derived-names.txt` | `pnpm check:derived-names` | **frozen** — a name a release emitted is never re-derived |

### 1 — `corabase` in `corabase.json`

<span class="since-badge" data-since="0.42">Since 0.42</span> A semver range, read like `engines` in a `package.json`: which runtime versions
this project accepts. Named `corabase` rather than `runtime` deliberately, because
`runtime` already means *who owns the process* (`managed` | `custom`) on an app. A
manifest written before the rename to Corabase says `rebase`, which is still read.

### 2 — `BUNDLE_FORMAT_VERSION` (currently 3)

The on-disk layout of a built bundle. A runtime refuses a bundle whose format is
newer than its own, and reads an older one where the layout allows it, which is
what lets the managed tier move a tenant onto a new image without anyone
rebuilding their project.

- **1** — `mode: "cms" | "baas" | "static"`, `entry.static` a single directory,
  `entry.admin` for a bundled admin.
- **2** — `kind: "backend" | "static"`, `entry.static` a list, `entry.admin`
  removed.
- **3** (0.31) — the schema is `entry.tables`, the compiled `backend/schema`,
  beside `entry.resources`, `entry.storage` and `entry.hooks`; `entry.config`,
  `entry.collections` and `entry.usersCollection` are gone. **Formats 1 and 2
  are refused, not upgraded**: they carry `config/collections`, which a runtime
  that reads `backend/schema` has nothing to read with, and booting one would
  introspect the database and serve a different API. The refusal names
  `cora migrate collections-to-tables`; migrate the source and rebuild. This
  was the one break of backward compatibility, taken with the runtime contract
  bump below.

**Bump it when** the layout changes such that an older runtime would misread a
newer bundle. The bump is what converts "boots and serves nothing" into a
refusal to start.

### 3 — `RUNTIME_CONTRACT_VERSION` (currently 1)

The bundle↔runtime contract major. Distinct from the `@corabase/server` package
version, which may release any number of minors and patches while this stays put.

**Read this before touching it.** The check is `!==`, not `>`:

> a bundle targeting contract *N* runs **only** on a runtime implementing *N*

so bumping it invalidates **every bundle ever built**, all at once, until each
is rebuilt. That is the intended severity — it is the "nothing old can run here"
lever — but it means a bump is a fleet-wide migration, not a release note. For
the managed tier it must be sequenced with a rebuild of every tenant's bundle.

If a change is *additive* and old bundles would still be correct, it wants
`BUNDLE_FORMAT_VERSION` (or nothing at all), not this. 0.31 bumped it to 2,
with bundle format 3: the schema model changed, and every tenant's bundle is
rebuilt from migrated source. 0.40.0 bumped it to 3, when the database side
moved to `cora`. 0.41.0 restarted Corabase's line at 1 for the same contract, so
a bundle that says 3 is read as 1 — the one exception to `!==` — and a bundle of
contract 2 is refused and told to rebuild with `cora build`.

### 4 — `AUTH_SCHEMA_VERSION` (currently 2)

Stamped into `corabase.schema_meta` and compared at boot. A runtime **refuses to
start** against a database migrated by a newer framework version, rather than
operating on a shape it does not understand — during a rolling deploy that is
the difference between half the fleet erroring and half the fleet corrupting.

Forward migration is automatic: `ensureAuthTablesExist` brings an older database
up. Note that this migration block is deliberately wrapped in `try/catch` and
logs rather than throwing — a limping boot beats a crash loop — so **"it
booted" proves nothing**. Every assertion in the upgrade suite reads the
catalogue or the data instead.

**Bump it when** a migration must not be skipped by an older runtime. Do not
bump for an additive, back-compatible column; there is a worked example of that
judgement in `packages/server-postgres/src/auth/ensure-tables.ts`.

### 5 — `manifest.schemaVersion`

A hash of the compiled table descriptors (`v2:…` since 0.31), emitted into the bundle manifest
and echoed by a generated SDK in the `x-corabase-schema` header
(`SCHEMA_VERSION_HEADER`). It exists so the platform can say "this app was built
against an older schema" instead of failing mysteriously at the first request.

`cora generate-sdk` writes the value into `schema.meta.ts`; pass it to the
client to send it:

```typescript
import { SCHEMA_VERSION } from "./generated/sdk/schema.meta";

const corabase = createCorabaseClient<Database>({
    baseUrl: "http://localhost:3001",
    tables: tablesDictionary,
    schemaVersion: SCHEMA_VERSION,
});
```

The backend reads that header on every data request. Drift never refuses a
call — an SDK a schema behind is usually still compatible, and shipping the
backend before the frontend is the normal deploy order — but when a request
fails with a 400 or a 404, the error carries the drift as its cause:

```json
{
  "error": {
    "code": "BAD_REQUEST",
    "message": "Unknown field \"authorName\" on table \"posts\"",
    "cause": {
      "code": "SCHEMA_DRIFT",
      "clientSchema": "v2:0e1c…",
      "serverSchema": "v2:9ab4…",
      "message": "This client was generated against schema v2:0e1c…; this backend serves v2:9ab4…"
    }
  }
}
```

So a renamed column reads as "your SDK is stale, regenerate it" rather than as
a field your own types insist exists. A request that succeeds is never told.

It covers **tables only** — their compiled descriptors, in which a hook is a
presence flag. A hook's code or a function edit does not change a client's
contract and must not invalidate every generated SDK. Because 0.31 moved the
hash from collections to descriptors, every database stamped `v1:` reports the
change once, with the restamp (boot the schema owner, or `cora db push`), and
every generated SDK reads as stale once.

### Who is calling

Two more identifying signals, neither of which gates anything on its own:

- **`GET /api/meta/schema-version`** is unauthenticated and answers with the
  project's `schemaVersion` *and* its `runtime` (`version` and `contract`). A
  CI job comparing its generated SDK against a live project needs no
  credentials, and neither does a client asking which runtime it is talking to.
- **`User-Agent: rebase-cli/<version>`** goes on every `cora cloud` request.
  The control plane's wire format runs ahead of what is published to npm, so it
  needs to be able to answer an old client with `CLI_TOO_OLD` and the minimum
  version — which it can only do for a caller that says who it is.

### 6 — Derived database identifiers

Every name this framework works out for itself rather than being told: a foreign
key column, a foreign key constraint, a junction table and its two key columns, an
enum type, a policy name, a `camelCase` column key's `snake_case` column. Since
0.31 tables are declared with `defineTable`, which derives exactly the names a
collection derived for an equivalent schema; `cora migrate collections-to-tables`
proves it per project by comparing the generated SQL byte for byte.

> **A derived identifier is frozen the moment a release emits it.**

Not "frozen until the next major" — frozen. The reasoning is different from the
other five contracts, and stronger. Those are versioned, so a mismatch can be
*detected* and refused. This one cannot: the name is written into a customer's
database on the day they deploy, and there is no version stamp on a column. Every
database provisioned by every release that ever shipped carries whatever it
derived, and no code in this repository can reach in and rename them all.

0.13 is the worked example. `generateForeignKeyName` learned to singularize
properly — `categorie_id` → `category_id`, `addres_id` → `address_id` — which is
unambiguously the better derivation, and it broke every aged database that had an
irregular plural. Boot-ensure migrated the column, so the data survived; the
project's checked-in `schema.generated.ts` did not, and the boot died on a column
that existed. Three commits, a new seam test, and a permanent entry in the upgrade
notes, in exchange for a nicer-looking column name nobody had asked about.

**If a derivation is genuinely wrong**, it changes for tables created
*afterwards*, behind a naming strategy recorded in the project — never
retroactively, and never as a side effect of improving the function underneath.

**The one legitimate override** is a change that makes the code agree with a name
the database *already has*. The worked example is identifier truncation: Postgres
silently cuts an identifier to 63 bytes, so a longer derived constraint name was
never the name in the catalogue — the derivation was describing an object that
did not exist under that spelling, and boot-ensure re-issued `ADD CONSTRAINT` on
every single boot because its comparison could never match. Truncating at
construction changes what this repo *derives* and changes nothing about what any
deployed database *contains*. That is the test to apply: not "is the new name
better", but "does any existing database have to change".

The other case where a name may change is a set of names that could never all
exist. A rule spanning several operations on a table of 42 bytes or more derived
`<table>_default_admin_write_insert`, `_update` and `_delete`, and all three cut to
the same 63 bytes. Postgres stored one policy, DELETE, and refused every admin
INSERT and UPDATE. Only when a rule's names collide like this are they derived
suffix-first, as `<head>_<hash8>_<op>`. Every name that works today keeps its
spelling. The next boot or push drops the one truncated policy and creates a
policy for each operation.

The one thing that is always safe is to *recognise* an old name in order to
migrate it: `legacyForeignKeyName` exists to be detected, never to be generated,
and the baseline pins those detections too. Dropping one silently un-migrates
every database still carrying that spelling.

**The gate.** `tooling/scripts/derived-names.mts` runs a naming-stress fixture — irregular
plurals, an `ss` ending, an acronym, a junction off a plural slug, explicit
overrides, a slug long enough to truncate — through both producers of schema DDL,
and renders every identifier either one names:

```bash
pnpm check:derived-names
```

A changed or removed line fails as a contract break, with the old and new spelling
side by side. A purely additive change also fails, but with "regenerate" — so the
baseline cannot drift underneath anyone.

It also pins that `cora db push` and the managed runtime's boot-ensure derive
the *same* names, which is a second contract hiding inside the first: they compile
the same tables through different code, and a project pushed once and booted
later must not end up with two schemas.

## What is *not* frozen

<span class="since-badge" data-since="0.42">Since 0.42</span> Said plainly, so nobody infers a promise that was never made:

- The authored TypeScript API — `defineTable` and `customizeTable`, `initializeCorabaseBackend`
  options, admin props, SDK method names. 0.31 replaced collections with tables in a
  minor, with a codemod that proves the generated SQL unchanged. Breaking changes land in minors and
  are announced in the changelog.
- `@corabase/studio`, `@corabase/mcp`, `@corabase/inference`,
  `@corabase/plugin-*` — these move fastest and have the fewest consumers.
- Anything under a package's `src/` that is not re-exported from its barrel.
  `packages/client/src/index.ts` carries a note explaining that its export list
  is curated precisely so an internal export cannot become public by accident.
- The database schema of *your* tables. That is yours; Corabase only owns the
  `corabase` schema (its tables) and the `cora` schema (its SQL helper
  functions, and the views that keep `cora.<table>` answering), with `rebase`
  beside them once a database has moved from that name (0.40) — the
  compatibility schema holding the old names — and, on a
  database provisioned before 0.13, the old `auth` schema until boot retires it.

## The gates that hold these

None of the above is a convention — each has a test that fails when it breaks:

| Gate | What it pins |
|---|---|
| `pnpm verify:corpus` | every bundle shape ever shipped, booted on today's runtime. Fixtures in `tests/fixtures/bundles/` are **hand-authored and frozen** — a fixture the builder regenerates moves whenever the builder moves |
| `pnpm verify:selfhost` | a real bundle built, folded, booted and fetched as a browser would |
| `upgrade-e2e.test.ts` | old database schemas (`schema-snapshots/`) met by the current runtime |
| `tests/e2e/tests/cli-init-e2e.ts` | a scaffolded project installed from **real tarballs**, not workspace links |
| `tests/e2e/tests/client-sdk-e2e.ts` | the end-user path: register → sign in → RLS-scoped reads → refresh → storage → realtime |
| `pnpm check:derived-names` | every column, constraint, junction, enum and policy name the framework derives — and that boot and `db push` derive them identically |
| `pnpm rls:check` | the generated schema's policies |
| `pnpm check:api-surface` | every export, and its members, of the five packages the image supplies — `@corabase/server`, `types`, `client`, `common`, `utils` — plus the `@corabase/server/functions` entry point, against the six sections of `contracts/server.api.txt`. These are the packages `infra/docker/entrypoint.mjs` symlinks over a deployed bundle's own copies, so removing an export from one is not a compile error for anyone — it is a boot failure across the fleet, during a rollout nobody asked for |
| `pnpm test:gates` | the gates' own tests, over fixtures — forty-seven files, `check:api-surface` and the release-bump check below among them — so a gate that stops seeing what it guards fails here. `check:api-surface` spent its whole life unable to see a member disappear from `const corabase` |
| `node tooling/scripts/check-release-bump.mjs` | that the bump level a release ships under matches what the release did to the baselines above — run by `publish.yml` before the changelog is stamped |
| saas CI | the control plane built against this repo's `main`, on its own pushes and nightly |

**Record a bundle fixture and a schema snapshot once per release.** The value of
both corpora is entirely in how far back the oldest one goes, and neither can be
backfilled after the fact.

### Not yet gated

The table above is what holds. These are the parts of the policy nothing holds
yet, listed so that nobody reads a promise into them:

- **No deprecation or support window.** While Corabase is `0.x` there is no written
  rule for how long a deprecated export survives before removal, or how long an
  older minor receives fixes. Security fixes land on the latest minor only.
- **The HTTP wire format has no gate.** No `check:*` script diffs request and
  response shapes against a baseline the way `check:api-surface` diffs exports; a
  changed response shape is caught only by an e2e suite that happens to read it.
- **CLI flags have no compatibility baseline.** The docs verifier fails when a
  flag the skills, the examples or the marketing site use disappears; nothing
  notices any other flag going, or a flag changing meaning.
- **A CI release records neither corpus.** The publish workflow records no bundle
  fixture and no schema snapshot; only the local release script tries, and it
  warns rather than stops when it cannot. 0.18 through 0.21 have no recorded
  project snapshot.
- **The export surface is a gate, not a contract.** Whether the runtime-provided
  packages' public exports become a seventh numbered contract — declared as the
  `check:api-surface` baseline, compatible additively within a contract major —
  is an open decision.

## Changing a contract

1. Decide which of the six it is. Most changes are none of them — but "none of
   the six" does not mean "uncontroversial". Removing or renaming an export of
   `@corabase/server`, or a member of one, is none of the six and is the single
   most dangerous change in the repository, because the code it breaks is already
   built and will not be recompiled. `pnpm check:api-surface` is what holds that
   line; whether it becomes a seventh numbered contract is an open decision (see
   *Not yet gated*, above).
2. Add a fixture or snapshot for the **old** shape first, and watch it pass.
3. Make the change and bump the constant.
4. Confirm the old fixture still passes, or that it now fails *with the message
   a user would need*. Both are valid outcomes; silence is not.
5. For contract 3, plan the rebuild of every deployed bundle before merging.
6. Contract 6 is the exception to steps 3 and 4: there is no constant to bump and
   no version to refuse on, because a column carries no version stamp. The step
   that replaces them is deciding not to make the change — see the section above
   for what the alternative looks like.

## Related

- [Upgrading](/docs/upgrading/) — what actually broke, release by release
- [Changelog](/docs/changelog/) — every change, including the ones that broke nothing
- [Runtime & Bundles](/docs/architecture/runtime-and-bundles/) — contract 3 — the bundle format a deployed project is already built against
