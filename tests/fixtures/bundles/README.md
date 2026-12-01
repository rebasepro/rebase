# The bundle corpus

Every shape of bundle Corabase has shipped, frozen, and booted against the current
runtime by `tooling/scripts/verify-bundle-corpus.mts`.

```bash
pnpm ci:e2e --lane selfhost          # starts a throwaway Postgres, runs it with the lane
CORPUS_DATABASE_URL=postgres://… pnpm run verify:corpus   # against a database you provide
```

## Why this exists

The managed tier moves projects onto new runtime images automatically, in waves,
without anyone rebuilding the project. The thing standing behind that promise was
a health gate watching request rates and error rates — which can see a crash loop
and cannot see:

- a bundle that quietly stopped loading its collections,
- a schema version that changed identity under an already-deployed project,
- an old manifest shape that now parses to something subtly different,
- RLS that stopped being applied at boot.

Those are precisely the regressions a fleet-wide auto-upgrade turns into an
outage for everyone at once. A corpus that catches them is what makes rolling
fleet patches automatically defensible at all, and until now it did not exist.

## The rules

**Fixtures are frozen. Do not regenerate them.** Each is recorded once and
frozen by hand, never re-produced by `rebase build`, and that is the whole point: a fixture the
builder regenerates moves whenever the builder moves, which is the one thing a
regression corpus must not do. A bundle here is a historical artifact.

**When a fixture stops working, that is the finding.** It means a bundle already
deployed in that era would stop working too. The fix belongs in the runtime, or
in a deliberate, documented compatibility break — not in the fixture.

**Each fixture owns its own tables.** They share one database, because that is
closer to the truth than a pristine database per bundle: a runtime upgrade always
lands on a database some earlier runtime already wrote to.

## What is in here

| Fixture | Specimen of |
| --- | --- |
| `format1-cms` | bundle format 1 — `mode: "cms"`, a bundled admin at `entry.admin`, `entry.static` absent |
| `format2-backend` | bundle format 2 — `kind: "backend"`, `entry.static` as a list |
| `format2-static` | bundle format 2 — `kind: "static"`, no database at all |
| `format3-tables` | bundle format 3, runtime contract 2 — `backend/schema` at `entry.tables`, functions, crons, `entry.uiConfig`; the reference app's backend as 0.31 builds it. Booted until 0.40; refused since 0.40 |
| `format3-contract3` | bundle format 3, runtime contract 3 — the same backend as 0.40.0 builds it (the database side is `cora`); contract 3 is 0.40.0's name for 1, so it is read as 1, booted, read and written (`posts`) |

The three format-1/format-2 fixtures are refusal specimens: this runtime refuses
them at manifest read with the codemod named, and that is what they assert.
`format3-tables` joined them at 0.40: a contract-2 bundle carries a pre-0.40
driver, which the image's framework packages would tell that the schema is
`cora`, so against a database still on `rebase` it would create an empty
`cora.users` beside the real one. It is refused at manifest read and told to
rebuild with `cora build`, and the managed tier keeps such a project on a
contract-2 image until it is. `format3-contract3` is the one that boots, and the
one the version-skew pass stages with each published driver in `DRIVER_SKEW`
(0.40.0 onward). Its manifest says contract 3, as 0.40.0 builds it: 0.40.0's
name for contract 1, where Corabase's line restarted with 0.41.0. The runtime
reads 3 as 1, and the fixture stays frozen as 0.40.0 wrote it.

`format1-cms` is the one carrying the most weight. New-bundle-on-old-runtime
is caught for free by the `bundleFormat` gate; **old-bundle-on-new-runtime is
caught by nothing** — a renamed field simply reads as absent and every gate keyed
on it skips in silence. `upgradeLegacyManifest` is what normalises it, and this
fixture is what proves the normalisation still runs.

## Adding one

Record one per release; the value is entirely in how far back the oldest one
goes.

1. Build the release's bundle once (`format3-tables` is the reference app's
   backend built with `--no-vendor --no-static`), then freeze it by hand: no
   `node_modules`, no source maps, a fixed `build.createdAt`.
2. Rename the tables in its `backend/schema` (and every reference to them) so the
   new fixture owns its own tables; `format3-tables` owns the reference app's.
3. Set `schemaVersion` in the manifest to what the CLI computes for those tables.
4. Add an entry to `CORPUS` in `tooling/scripts/verify-bundle-corpus.mts`, with
   the `probe` table it is read from and written to.

A bundle needs both halves of its schema story to work, and the failure modes are
easy to miss:

- `backend/schema/*.js` (`entry.tables`) — the tables the runtime serves,
  compiled from `defineTable`. Without them it boots and serves nothing.
- `backend/src/schema.generated.js` — what the query layer resolves a table
  to. It must export `tables`, `enums` and `relations`; the individual `pgTable`
  exports are for drizzle-kit and for humans. **A bundle missing the `tables`
  export boots, answers `/health`, and 500s on the first read.**

## A note on the schema-version check

It recomputes the hash from the bundle's tables rather than trusting
`GET /api/meta/schema-version`. The endpoint returns the manifest's declared
value verbatim whenever a bundle declares one, so comparing the two compares the
manifest to itself — it passed a fixture whose declared version had been
deliberately corrupted to `v1:deadbeef…`. The manifest's value is the CLI's
answer frozen at build time; the recomputation is the runtime's answer now. Those
parting company means every deployed bundle's declared version is wrong and SDK
drift detection has silently stopped meaning anything.
