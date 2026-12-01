---
title: Runtime and Bundles
sidebar_label: Runtime & Bundles
description: How a Corabase project separates into a project bundle and a versioned runtime, and why that separation is what makes upgrades, multi-repo apps and managed hosting possible.
---

## The two halves of a deployment

A Corabase deployment is two things, not one:

- **The bundle** — your project. Compiled tables, hooks, functions and cron
  jobs, plus a generated manifest describing what they need.
- **The runtime** — the engine. `@corabase/server`, shipped as the published
  `rebasepro/server` container image.

They are built, versioned and shipped separately. That single decision is what
everything else on this page follows from: because the engine is not baked into
your application image, it can be replaced underneath your project — for a
security fix, a performance improvement, a new feature — without rebuilding
anything you wrote.

```
  your repository                 built artifact              running container
  ───────────────                 ──────────────              ─────────────────
  backend/schema/*.ts       ──►   dist-bundle/backend/schema/  ──►  rebasepro/server
  backend/functions/*.ts          dist-bundle/backend/             + /bundle mounted
  corabase.json                     dist-bundle/manifest.json
```

The runtime you self-host is the same runtime Corabase Cloud runs. There is no
separate "platform" build, and nothing about the managed tier is unavailable to
someone running `docker compose up`.

## Building a bundle

```bash
cora build
```

This regenerates the database schema from your tables, type-checks and
compiles them, resolves import specifiers so Node can load the output directly,
and writes `dist-bundle/` containing:

| Path | What it is |
| --- | --- |
| `manifest.json` | Generated. The contract this bundle claims to satisfy. |
| `package.json` | Generated. Your project's runtime dependencies. |
| `backend/schema/` | Compiled tables: the `index` that exports them, and one module per table. |
| `backend/resources.js`, `backend/storage.js`, `backend/hooks.js` | The compiled modules the runtime reads beside the tables, when the project has them. |
| `backend/functions/` | Compiled server functions. |
| `backend/crons/` | Compiled cron jobs. |
| `backend/src/schema.generated.js` | Compiled database schema. |

The manifest is worth understanding, because it is what a runtime validates
before it agrees to boot:

```jsonc
{
  "bundleFormat": 3,
  "runtime": { "range": "^1", "builtAgainst": "0.40.0", "contract": 1 },
  "schemaVersion": "v2:3f0c9a1e7d2b5c48",
  "kind": "backend",
  "entry": {
    "tables": "backend/schema",
    "resources": "backend/resources.js",
    "storage": "backend/storage.js",
    "functions": "backend/functions",
    "static": [{ "path": "/", "dir": "static/admin", "spa": true }]
  },
  "tables": ["authors", "posts", "tags", "users"],
  "hooks": { "native": false },
  "storage": { "authorize": true },
  "deps": { "declared": { "zod": "^4.4.3" } }
}
```

`bundleFormat`
3 and runtime contract 1: the schema is `entry.tables`, the compiled
`backend/schema` directory, beside `entry.resources`, `entry.storage` and
`entry.hooks`. `schemaVersion` starts with `v2:` — it is computed from the
compiled tables.

`kind` is either `backend` — boot the server, plus any static apps in
`entry.static` — or `static`, which serves those assets and nothing else: no
database, no auth. Whether a backend declares its tables in code or
introspects them from the live database is not a third kind; it is simply
whether `entry.tables` is there.

## Running a bundle

```bash
cora start                       # locally
docker run -v ./dist-bundle:/bundle rebasepro/server   # anywhere
```

`cora start` loads the bundle in-process, so signals and stack traces reach
you directly. Locally it links your already-installed dependencies into the
bundle so there is no second install; a deployment installs the bundle's own
`package.json` instead.

## Compatibility

Two version numbers govern whether a bundle and a runtime can work together, and
they are deliberately not the package version.

**`bundleFormat`** is the on-disk layout. A runtime refuses a newer format
rather than half-loading it. An older bundle on a newer runtime keeps working
where the layout allows it — that is the point of the separation — with one
break: **a format-1 or format-2 bundle is refused** by a 0.31 runtime. Those
bundles carry `config/collections` — `defineCollection` objects — and a runtime
that reads only `backend/schema` has nothing to read them with; booting one
would introspect the database instead of serving the declared tables. The
refusal names the fix: run
[`cora migrate collections-to-tables`](/docs/cli/schema/#cora-migrate) on the
project's source, then rebuild the bundle.

**`runtime.contract`** is the interface between a bundle and the engine. It is
`1`: Corabase's line restarted there with 0.41.0. 0.40.0 called the same contract
`3`, so a bundle that says `3` is read as `1`; a bundle of contract `2` (0.31
through 0.39) is refused and told to rebuild with `cora build`. Within
one contract major, any bundle that validated keeps validating. Patches and
minors are drop-in; a major is not, and a runtime will refuse a bundle from a
different one rather than start and misbehave later.

This is why upgrading Corabase in a self-hosted deployment is a tag change:

```yaml
image: rebasepro/server:0.40.0   # a newer tag — your bundle is untouched
```

## Development uses the same path

`cora dev` boots the same runtime over your TypeScript source instead of a
compiled bundle. Hot reload still works, and development predicts production
because both go through one boot path rather than two implementations that
drift.

A project that needs something the stock runtime does not do can still write its
own `backend/src/index.ts` and import the server as a library. `cora dev`
detects it and runs it. See [Custom server](/docs/backend/custom-server/) — you
lose the stock runtime, not the API surface.

## What the runtime reads from the environment

The runtime is configured entirely by environment variables, because that is what
every deployment target agrees on.

| Variable | Meaning |
| --- | --- |
| `DATABASE_URL` | Connection string for the default database. Required. |
| `JWT_SECRET` | Signing secret, at least 32 characters. Required in production. |
| `CORS_ORIGINS` | Comma-separated origins allowed to call the API. Required in production. |
| `PORT` | Port to bind. Default `3001` locally, `8080` in the image. |
| `CORABASE_SERVICE_KEY` | Server-to-server key granting admin access. |
| `CORABASE_METRICS` | `true` to expose Prometheus metrics at `/metrics`. |
| `CORABASE_MIGRATE_ON_BOOT` | `ensure` — the default everywhere, production included — runs the additive provisioning pass; `none` leaves the schema alone. Any other value refuses to boot, and the runtime image refuses `push` too. |
| `CORABASE_SERVE_STATIC` | Serve the bundle's static assets from this process. Default on. |

Several databases and several buckets are configured by suffixing the variable
with the source key — see [Multiple databases and
buckets](/docs/backend/multiple-sources/).

## Endpoints the runtime always serves

| Path | Purpose |
| --- | --- |
| `GET /health` | Readiness. Performs a database round-trip. |
| `GET /livez` | Liveness. Deliberately does *not* touch the database, so a database blip cannot make an orchestrator kill a healthy process. |
| `GET /api/meta/schema-version` | The current schema version. Unauthenticated — it is a version stamp, not a schema. |
| `GET /api/schema/tables` | The tables, as each caller may see them — what the admin panel renders from. See [Endpoints](/docs/backend/endpoints/#schema). |
| `GET /api/meta/contract` | The schema version, the runtime, and every table as an administrator sees it. Needs `schema:read`. |
| `GET /metrics` | Prometheus metrics, when `CORABASE_METRICS=true`. |
