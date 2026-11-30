---
title: CLI Reference
sidebar_label: CLI
description: Corabase CLI commands for project initialization, schema generation, database migrations, and SDK generation.
---

## Overview

The Corabase CLI (`rebase`) manages your project from scaffolding to deployment.

## Installation

```bash
pnpm add -g @corabase/cli
```

Or run any command without installing it: `pnpm dlx @corabase/cli <command>`.

## Machine-readable output

`--json` is the switch, and outside the `cloud` family it is the only one: `corabase status`, `corabase resources`, `corabase apps list`, `corabase upgrade` and `corabase verify` then put one JSON value on stdout — the result, or a `{"error": {"message", "code", "hint", "issues"}}` envelope with a non-zero exit — on **every** exit of the command, so a caller can parse stdout unconditionally. Without it they write human text and failures go to stderr. `corabase cloud` uses the same envelope and is the one exception to the switch: it also turns JSON on by itself when stdout is not a TTY, or when `CORABASE_JSON=1` is set. So `corabase cloud status | cat` is JSON while `corabase status | cat` is not — in a script, pass `--json` explicitly rather than relying on either rule.

## Commands

### `corabase init`

Initialize a new Corabase project:

```bash
corabase init [directory]
```

Sets up a `backend/` (the tables in `backend/schema/`) and a `frontend/` (the admin panel, with its table customizations in `frontend/src/cms/`); `--headless` scaffolds the `backend/` alone, with no `backend/schema/`. [Project structure](/docs/getting-started/project-structure/) shows both trees.

| Flag | What it does |
|---|---|
| `-t, --template <preset>` | `blog`, `ecommerce` or `blank`. Default `blog` |
| `--headless` | Backend only — no admin panel and no `backend/schema/`: the server serves the database's own tables. `--template` has no effect, because there are no tables to seed |
| `-y, --yes` | Never prompt. **Required wherever there is no terminal to answer**, such as CI. It skips git init and dependency install — the interactive defaults say yes to both, so pass `--git` / `--install` if you want them |
| `-i, --install` | Install dependencies after scaffolding. Without it, init asks (default yes); under `--yes`, nothing is installed |
| `--no-install` | Install nothing, and do not ask |
| `-g, --git` | Initialize a repository and make the first commit. Without it, init asks (default yes); under `--yes`, no repository |
| `--database-url <url>` | Use an existing database instead of the managed one. It must be a `postgres://` or `postgresql://` URL: anything else is refused before a file is written, and the interactive prompt asks again |
| `--introspect` | Generate `backend/schema` from that database. Implies `--template blank` and needs `--install` |
| `--project <slug>` | Link the scaffold to a Corabase Cloud project |
| `--setup-key <key>` | The one-time key authenticating that link |
| `-a, --agent <name>` | Set up AI coding agents: the [skills](/docs/ai/skills) and the [MCP server](/docs/ai/mcp). Repeatable or comma-separated — `claude`, `cursor`, `windsurf`, `gemini`, `codex`, `kiro`, `copilot` or `all`. Without it, `init` asks and pre-ticks the agents installed on the machine; under `--yes`, none |

### `corabase dev`

Start the development server:

```bash
corabase dev
```

Starts both frontend and backend with hot reloading, and regenerates the Drizzle schema and the SDK types (`generated/sdk/`) on start and on every save under `backend/schema/`. The backend it starts also serves the [remote MCP endpoint](/docs/ai/remote-mcp/) at `/mcp` with nothing to configure, unless a `CORABASE_MCP_ENABLED` line in the shell or in `.env` decides otherwise; the banner's `MCP:` line prints its URL, and [`corabase mcp connect`](/docs/cli/project/#corabase-mcp) connects an AI client to it.

Both ports are derived from the project's path so several Corabase projects can run
side by side. Use the URLs `corabase dev` prints. Pin one with `corabase dev --port 3001`.

A static app in `corabase.json` with no build step (no `build`, and `output` is
its `root`, such as a plain HTML site) is served by the backend from that
directory, at its `path`, as `corabase start` serves it from the bundle, and
`FRONTEND_URL` is set to it (on the backend's port) so emailed links land there.
Its [`redirects` and `cleanUrls`](/docs/architecture/redirects-and-clean-urls/) are served too, and an app that declares redirects needs no `index.html`.
An app with a build runs in Vite on its own port, and `FRONTEND_URL` is Vite's.

An edit to `.env` restarts the backend, which reads the file again, as the admin panel does. What
`corabase dev` sets itself is kept until you restart it: `PORT`, and
`DATABASE_URL` when it is on the managed database or on Docker.

With
`--database-url`, `corabase dev` first checks that something answers at that host
and port. If nothing does, it says so, naming the flag, and exits `1` with
nothing started; it also leaves the database `.env` names alone, never starting
its compose container.

### `corabase build`

Build the project into a deployable bundle in `dist-bundle/`:

```bash
corabase build
```

The bundle is the artifact you deploy — the runtime image loads it, so there is no
application image to build yourself. Useful flags:

| Flag | Effect |
|------|--------|
| `--output <dir>` (or `--out`) | Write the bundle somewhere other than `dist-bundle/` (one app at a time) |
| `--vendor` | Always install and ship the bundle's dependencies |
| `--no-vendor` | Never vendor; the pod installs them on every start |
| `--skip-type-check` | Skip typechecking (faster, less safe) |
| `--no-static` | Do not fold the frontend into the backend bundle (each static app still gets its own bundle) |
| `--skip-static-build` | Fold the frontend as already built, without running its build command |

A frontend — every static app of `corabase.json` with a Vite config — whose config does not use `rebaseBackendGuard()` (from
`@corabase/app/vitePlugin`) is refused: it is what keeps server code out of the
browser bundle, and it keeps Vite from inlining a backend file as a `data:` URL
(it fails the build, naming itself, when another plugin replaces its
`build.assetsInlineLimit`). `frontend/src/cms/ui-config.json` is carried into the bundle as
`entry.uiConfig`, the workspace presentation a deployed backend serves.

Dependencies are vendored by default so a new instance does not pay a 35–55
second install. A tree that grows past 2 GB on disk is dropped instead, because
the upload limit is 1 GB compressed.

Every static app the
bundle carries gets a brotli (`.br`) and a gzip (`.gz`) copy beside each
content-hashed asset of 1 KB or more — the files a browser caches for a year.
The runtime sends the one the browser accepts, so those files cost no
compression work per request, the first visit after a deploy included, and
browsers that accept brotli get it (about 11% smaller than gzip on the admin's
JavaScript). Your frontend's own build output is left as it was; only the copy
in the bundle changes. On the example app this adds under a second to the build
and about 2.4 MB to the bundle.

### `corabase upgrade`

Move every `@corabase/*` package the project pins to one release, then
install with the package manager its lockfile names. `corabase upgrade` takes the
latest; `--to 0.21.0` an exact version, with no registry lookup; `--to canary` a
dist-tag. Each pin in `dependencies`, `devDependencies` and
`optionalDependencies`, in every `package.json` under the project, keeps its `^`
or `~`, and nothing else in the file changes. `peerDependencies` and
`workspace:`, `link:`, `file:`, git and tag specs are listed and left alone.
Overrides in `pnpm-workspace.yaml` and `package.json` move too, but a `link:` or
`file:` override wins over every pin: it is reported, and
`--drop-local-overrides` removes it. `--dry-run` writes nothing, `--no-install`
skips the install, and `--json` prints one document.

A project on a prerelease, such as a canary, stays on its channel unless `latest`
is newer. A dist-tag that would move a pin backwards is refused
(`downgrade_refused` under `--json`) unless you pass `--allow-downgrade`; an exact
`--to` is applied, and flagged as a downgrade. A `--dry-run` of an upgrade the
real run would refuse shows what would move and exits 0, and under `--json` its
document carries the refusal as `wouldRefuse` (`{ code, message, hint }`).
Once installed, it also refreshes the project's [agent skills](/docs/ai/skills/#updating-the-skills) from the new CLI (`skills` in the `--json` document). Other commands end with a line on stderr when a newer release is out; [`CORABASE_NO_UPDATE_CHECK=1`](/docs/getting-started/configuration/) hides it.

### `corabase start`

Run the built bundle the way a deployment runs it:

```bash
corabase start
```

Reads `PORT` and the rest of `.env`, unlike `corabase dev`, in the `NODE_ENV` they
set. A scaffolded `.env` says `development`, so the first account to register
still becomes the admin, and `corabase start` says so at the top; set `NODE_ENV=production`
for a production server. `corabase start --bundle ./dist-bundle` runs a bundle elsewhere.

`corabase start` starts no database, and the scaffold's `.env` has no
`DATABASE_URL`, so a local run on the database `corabase dev` uses is
`DATABASE_URL="$(corabase db url)" corabase start`.
Without one, it prints that line before booting.

### `corabase apps list`

Show the apps this repository declares:

```bash
corabase apps list
```

A repository can declare more than one deployable app — a backend and a marketing
site, say. This is how you see what `corabase build` and deployment will act on.

### `corabase eject`

Take ownership of the server process and its image:

```bash
corabase eject
```

Writes the backend entrypoint and a `Dockerfile` into the project and flips its
backend over, so the repository builds its own image instead of running the
published runtime. From then on **platform runtime upgrades no longer reach it**,
and CORS, auth wiring, storage and shutdown become yours to configure.

Preview it with `corabase eject --dry-run`, which lists what would change and
changes nothing. `--force` replaces an existing `backend/src/index.ts` or
`env.ts`, keeping the current file as `<name>.bak`.

The ejected server
keeps local uploads in the project's `uploads/`, run from source or compiled, as
`corabase dev` does. It runs in `backend/`, so a relative `STORAGE_PATH` there is
read from `backend/`.

### `corabase schema generate` / `corabase schema stale`

```bash
corabase schema generate       # backend/schema → backend/src/schema.generated.ts
corabase schema stale          # name what differs from the tables, exit 1 if anything does
corabase schema stale --fix    # regenerate the file instead
```

Every command that reads the schema takes `--schema-dir <dir>` for a project
that keeps it elsewhere; `--collections` was removed. `corabase dev` keeps the
file current, so `stale` is the check for a build or CI. See
[Schema Generation](/docs/cli/schema/).

### `corabase db`

```bash
corabase db push                 # apply the tables to the database (development)
corabase db generate             # write a SQL migration file
corabase db migrate              # apply the pending migrations
corabase db url                  # print the connection string this project uses
corabase db pull --from <url>    # copy another database into the local one
corabase db backup               # pg_dump; db backups list and db restore beside it
corabase db branch create <name> # a copy to work on; switch, list and prune it too
corabase db stop                 # stop the managed development database
corabase db reset                # delete it and start over
corabase db request-role migrate --to <role> # move requests to another Postgres role
corabase db provision --print    # the SQL that sets up the request role, for a DBA
```

Each is on [Database Commands](/docs/cli/database/), with the order in which a
command picks its database; `push`, `generate` and `migrate` are covered in
depth on [Schema Generation](/docs/cli/schema/).

### `corabase console`

A Node REPL with the project's data open, or one snippet run with `-e`:

```bash
corabase console
corabase console -e "rebase.dataAsAdmin.posts.find({ limit: 5 })"
```

`rebase` (`dataAsAdmin`, `sql`, `withAuth(user)`) and `tables` (the
project's tables, loaded from `backend/schema`) are in scope, and top-level
`await` works. The database is resolved as `corabase db push`
resolves it, and opening it changes nothing in it. With `-e`, the awaited result
is printed as JSON on stdout and a throw exits `1`. Flags: `--eval`/`-e`,
`--schema-dir`, `--database-url`, `--docker`. See
[Scripts and the Console](/docs/backend/scripts/).

### `corabase migrate`

One-way moves from a layout this release no longer reads:
`corabase migrate collections-to-tables` (`config/collections` → `backend/schema`
and `frontend/src/cms`) and `corabase migrate sdk-calls` (`data.collection("x")`
→ `data.table("x")` in your own code). Their flags, what they write and the
"Review before deploying" section are on
[Schema Generation](/docs/cli/schema/#corabase-migrate).

### `corabase apps init` / `corabase apps config`

```bash
corabase apps list             # the apps this project declares
corabase apps init             # write a corabase.json inferred from this project
corabase apps config <app>     # the client configuration for one app
```

`apps init` takes no name: it infers every app from the project and writes the
whole `corabase.json`, and refuses to replace one that exists unless you pass
`--force`.

A name argument is
refused. `--force` keeps what inference cannot know from the file it replaces:
each app's name, its `path` and its `cms` route. Everything else is inferred
again, and a declared app it no longer finds is named as removed, so on a
scaffold it writes back the `corabase.json` the scaffold shipped. The static
app's build command uses the project's package manager.

For a
checkout not linked to a Cloud project, `apps config` says it is not linked,
whether or not `corabase dev` is running, and gives the backend's URL as
`corabase dev` serves it.

### `corabase apps add admin`

```bash
corabase apps add admin                  # at /, or at /admin when another app is at /
corabase apps add admin --path /console  # anywhere else, or an https URL of its own
```

Adds the admin panel to a headless or ported project, as `corabase init` would have written it. What it writes, which version it pins and when it refuses: [Adding an admin panel later](/docs/getting-started/headless/#adding-an-admin-panel-later).

### `corabase status`

Everything this project declares, and whether the environment actually binds it:

```bash
corabase status               # every resource, and the variables it reads
corabase status --json        # machine-readable
```

```
  backend  ·  managed  Corabase's runtime boots your bundle
  declared in  backend/resources.ts
  configured by  .env

  buckets
  ✓ media  s3 · account:minio
      ✓ S3_BUCKET__MEDIA
      ✓ S3_ACCESS_KEY_ID__MINIO (shared, for S3_ACCESS_KEY_ID__MEDIA)
  ○ exports  s3
      · S3_BUCKET__EXPORTS not set
      └ declared, not configured — uploads here answer 501 STORAGE_SOURCE_NOT_CONFIGURED
```

Three files decide what a backend can reach, and this prints all three together:
`corabase.json` says where your code is and who runs the server,
`backend/resources.ts` says what the project needs, and the environment says how
to reach each thing. Everything else — `rebase.resources.json`, the bundle
manifest — is generated from the middle one for readers that cannot run your
code, and you never write it.

A `○` is the state worth knowing about before a deploy rather than after:
declared, not configured. A `✗` means the environment sets something *wrongly*,
which refuses the boot rather than degrading.

A
`rebase.resources.json` that no longer matches the declarations gets a `○` line.
One that has not been written yet does not: `corabase build` writes it on every
build, so a project that has never been built, such as a fresh scaffold, has
nothing to fix.

### `corabase resources`

What this project declares it needs — the databases, buckets, topics and
queues `backend/resources.ts` asks for, and the crons and functions its files define:

```bash
corabase resources            # list them
corabase resources --write    # regenerate rebase.resources.json
corabase resources --check    # fail if the committed graph is stale
corabase resources --json     # machine-readable
```

`corabase resources --check` is the flag a CI job uses to fail on a
`rebase.resources.json` that no longer matches `backend/resources.ts`.
`--json` combines
with it: on drift, `corabase resources --check --json` exits 1 with an error
envelope (`resource_graph_missing` or `resource_graph_stale`), and on success
the graph carries `check.status`. `--write --json` writes the file and reports
`written.changed`.

A resource is declared in `backend/resources.ts` — `database("analytics")`,
`bucket("media")`, `topic("signups")`, `queue("thumbnails")` — or is a file
under `backend/crons` or `backend/functions`, and never written by hand in
`rebase.resources.json`, which is generated from those declarations so a host can
read what a project needs without building it. Each entry records who uses it
(`table:events`, `column:posts.cover`, `function:report`).

A backend also has a default database and a default storage source that nobody
declares. Both are listed here, marked `implicit`, and neither is written to
`rebase.resources.json` — the host supplies them, so recording them would ask
for something to be provisioned that nobody asked for.
Declaring a named
one, such as `bucket("media")`, leaves the default where it is, so both are
listed. Only declaring the default itself, or marking one bucket
`default: true`, replaces it.

To see what the platform holds for a project against what its code declares,
and to remove a provisioned database the code no longer names, see
[`corabase cloud resources`](/docs/cli/cloud#resources).

`corabase cloud` — every command for Corabase Cloud: auth, project link, deploys, config, databases, resources, compute and more — has [its own page](/docs/cli/cloud).

### `corabase generate-sdk`

```bash
corabase generate-sdk
```

Writes a typed client for the tables `backend/schema/index.ts` exports to
`generated/sdk/`, with `TableName` and `tablesDictionary`; `--from <link|url>`
reads a running backend's contract instead. `--register` also types
server-side data: it writes the types and the `Register` declaration to
`backend/generated/` and remembers it in `corabase.json` (`registerDatabase`).
See [Typed server-side data](/docs/backend/typed-server-data) and
[Schema Generation](/docs/cli/schema/#corabase-generate-sdk).

### `corabase doctor`

```bash
corabase doctor
```

The command to run when something is wrong and you do not yet know what. It
reports and never changes anything, so it is safe against any database you can
reach.

**Without a database.** These run first, because everything that stops a project
from working at all happens before a table can be compared:

| Check | Why |
| --- | --- |
| Node version | Against the range the CLI declares. Too old is not reported as "unsupported Node" — it is a syntax error inside a dependency. |
| Package managers | Two lockfiles in one project. `npm install` in a pnpm workspace rewrites `node_modules` into a layout pnpm disagrees with, and the symptom is `Cannot find module` hours later. |
| Duplicate slugs | Two tables declaring the same slug. The schema refuses to compile on it, and this names both. |
| `.env` sanity | A `JWT_SECRET` shorter than 32 characters (which production refuses to boot on), and `NODE_ENV=production` with neither `CORS_ORIGINS` nor `FRONTEND_URL`. Values are never printed. |
| `@corabase/*` version skew | The same package pinned to different versions across the project's `package.json` files. Two copies break `instanceof` between them, which fails as a type guard rejecting its own type. |
| Connection strings | An unencoded `=` in a URL parameter, which PostgreSQL's own tools refuse to parse — so backups and `psql` break while the app keeps working. |
| Custom functions | What each function needs from its host, and which of them would not run on an edge runtime. |

**Against the database** — the project's own, resolved the way `corabase db url`
resolves it, so on a fresh scaffold it is the managed database, which `doctor`
starts:

| Check | Why |
| --- | --- |
| Tables → generated schema | Whether `schema.generated.ts` is stale. |
| Tables → database | Missing tables, columns, enums, foreign keys and junctions. |
| Required extensions | A `col.vector()` column needs pgvector, which Corabase installs only where a project declared it. |
| Schema stamp | Whether this database was provisioned from these tables. A hash, so it can say the two disagree and never which is ahead. A `v1:` stamp from a runtime before 0.31 is reported once, with the restamp: `corabase db push`. |
| Tables → SDK types | Whether the generated typed SDK is stale. |
| RLS policies | Whether the database's policies match the `rls` you declared, and whether any policy names a role this server cannot use. |

If the database is unreachable, its phases are reported as skipped with the
reason and the rest still runs — see [Troubleshooting](/docs/troubleshooting/).

Exits non-zero when a check finds an error, or when a phase could not run
because the database it was given refuses connections. A phase skipped because
no database could be resolved is not a failure.

`corabase doctor --policies` runs only the RLS checks — no schema diff, no SDK
types — and fails closed, which makes it the form to use as a CI gate against a
deployed database.

`corabase doctor --database`
runs only the database preflight: whether the role signed-in requests run as
exists, is restricted and can be switched to, which other logins can switch
into it, whether every role may connect, and which tables, grants and policies
Corabase would share with other roles. Each finding names the SQL to run as an
administrator, the `rls` setting that adapts Corabase to the database instead, or
both. It reads the catalogue and changes nothing, and exits 1 when a finding is
a failure. It works on a headless project too. See
[Running on an existing or shared database](/docs/deployment/existing-database/).

### `corabase verify`

```bash
corabase verify
corabase verify --json
corabase verify --live
corabase verify --live --database-url postgresql://…
```

Whether the tables are safe to ship, in one fast command for CI and for an
AI agent's hooks. Offline by default, and it never changes anything.

| Step | What fails it |
| --- | --- |
| Table definitions (`schema`) | `backend/schema` does not load or does not compile, through the loader the backend boots from: a relation to a table the index does not export, `rls: "inherit"` with no `defaultRls`, a table with no primary key — one finding per problem. A table with no `rls` is one of them. |
| RLS coverage (`rls`) | A table with a `user_id`, `owner_id`, `organization_id` or `tenant_id` column whose rules — its own, or the `defaultRls` it inherits — let a role read every row regardless of it. A warning. `rls-policy-recursion`: a rule that reads its own table in a subquery, or two tables whose rules read each other, which Postgres refuses to expand, so every statement it guards fails with `42P17 infinite recursion detected in policy`; the finding names the table it reads and the fix, moving the read into a `SECURITY DEFINER` function. An error, or a warning when the loop is not certain. |
| Migration freshness (`migrations`) | A table or column the tables declare that no file in `backend/drizzle/migrations` creates, or one they dropped that a migration still creates. Skipped for a project with no migrations yet. |
| CMS customizations (`cms`) | A `customizeTable(...)` in `frontend/src/cms` (or the `src/cms` of a static app in `corabase.json`) that does not match the tables, read statically — the modules are not run. `cms-unknown-table`: the slug names no table, so the panel ignores it (the closest slug is suggested). `cms-unknown-field`: a key under `fields` is neither a column nor a relation (a column's SQL name is answered with its key). `cms-hidden-required`: a field kept off the form (`hiddenInForm`, `readOnly`, `disabled`) whose column is `NOT NULL` with no default and nothing the server fills, so creating a record from the panel always fails; a warning when a `beforeSave` hook or transform may fill it, and silenced by `filledByServer`. `cms-duplicate-customization`: one slug customized twice. `cms-not-static` (a warning): a call whose slug, options or `fields` are not literals or a same-file `const`, so nothing in it was checked. `cms-ui-config-not-mounted` (a warning): `frontend/src/cms/ui-config.json` exists but `<RebaseCMS>` is not given it as `uiConfig`. `cms-backend-guard-missing`: the frontend's Vite config does not use `rebaseBackendGuard()`, so `corabase build` would refuse it. A headless project has no `frontend/src/cms` and skips the step. |
| Live RLS audit (`live`) | With `--live`: the [`rls-check`](/docs/rls-check) catalogue against the project's database, and whether every migration has been applied. The database is resolved as the `db` commands resolve it — `--database-url`, `DATABASE_URL`, `--docker`, otherwise the managed development database. A database that is not configured or does not answer is an error, not a skip: the audit was asked for. A `USING (true)` read policy compiled from an `access: "public"` rule is a warning while the API requires a token (`AUTH_REQUIRE`, on by default) — every signed-in user reads every row — and an error with `AUTH_REQUIRE=false`, where the rows are anonymous. |

`--json` prints one object, `{ ok, schemaDir, steps, findings, summary }`:
each step is `{ id, title, status, detail? }` (`status` is `passed`, `failed`,
`warnings` or `skipped`), and each finding carries `step`, `check` (a stable
kebab-case kind), `severity`, `message`, and when they apply `fix`, `table`,
`file`, `line` and the dotted `path` into the table (`posts.rls[0]`) — so an agent can
repair what it broke. `summary` counts `errors` and `warnings`. `--quiet` prints nothing when everything passes. Exits non-zero on
an error; warnings do not fail.

A scaffolded project runs it for Claude Code after every edit under `backend/schema/`: see
[`corabase skills install`](#corabase-skills-install).

### Commands for a running app

`corabase api`, `corabase data`, `corabase users`, `corabase cron`, `corabase logs`, `corabase functions`, `corabase rls simulate`, `corabase auth login` and `corabase storage ls|cp|rm|url|stat` act on a running app through its API: the local `corabase dev`, a server you name with `--url`, or a Corabase Cloud project with `--project`. See [A running app](/docs/cli/project/).

### `corabase auth`

Authentication management commands:

```bash
corabase auth reset-password --email admin@example.com --password NewPassword123!
```

### `corabase api-keys`

Manage the project's service API keys — the credential an agent, script or
another service uses, as opposed to an end user's session:

```bash
corabase api-keys list
corabase api-keys get abc123-def456
corabase api-keys create --name "Blog CI" --scopes data:read:posts,data:write:posts --expires-in 90
corabase api-keys create --name "Ops" --full-access --roles admin --expires-at 2027-01-31
corabase api-keys revoke abc123-def456
```

`--scopes` names what the key may do, comma-separated or repeated; `--full-access`
gives it every scope the service key holds except `keys:*`. `--roles` adds RLS
roles beside `service`, `--expires-in` takes days and `--expires-at` an ISO date.
`corabase api-keys scopes` lists every scope the backend knows. A key is shown once.
The key's scopes and the row-level security of the identity it acts as both apply.
See [API keys](/docs/backend/api-keys/).

### `corabase storage`

Whole-store
maintenance of stored files, through the running backend with
`CORABASE_SERVICE_KEY` from `.env`:

```bash
corabase storage orphans                         # files no row names
corabase storage orphans --source media --delete # and delete them, after asking
corabase storage move --from "(default)" --to media --prefix avatars
corabase storage move --from "(default)" --to media --prefix avatars --delete-source
```

`orphans` reads every row of every table as stored (soft-deleted rows
included, past every `beforeQuery` and `afterRead` hook) and every
[history](/docs/backend/history/) entry, since a revert restores what it holds.
It lists the files of one source (`--source`, the default source when left out)
that no string in any of them names: a key, a URL, a `rebase-storage:`
reference in a text. Files newer than `--older-than` hours (24 by default) are left out,
because the admin panel uploads a file before the row that names it is saved.
The scan runs on the backend in the background, so a project too big to scan
inside one request (behind an ingress that times it out) still finishes. The
CLI starts it, then shows its progress (files listed, rows read, tables
done, and any that could not be read) until it is done. With the
[job queue](/docs/backend/jobs/) on, the scan is a `storage.orphans` job that
the job workers run. Without it, the scan runs inside the server process that
was asked, and the CLI says so: restarting that process stops the scan. A scan
is one job attempt, limited by `jobs.timeoutMs` (15 minutes by default). Raise
it, or set it to 0, for a source that takes longer. `--json` prints the same
report as before, plus its `scanId`.

`--delete` asks before it deletes (`--yes` skips the question, and is required
with no terminal). It deletes only from the scan just printed, and only within
15 minutes of that scan completing. Nothing is deleted while a table
cannot be read: a table with read hooks on a database whose driver
cannot read past them counts as unread. Before deleting anything, the server
reads every row and history entry again against the listed files. Then it asks
for each file again right before deleting it. A file that a row names now,
that was uploaded again since the scan, or that is gone is kept, and the CLI
lists it as kept. Files that only tables Corabase does not serve name look
unused: check before deleting. Against a backend from 0.25.1 or earlier, the
CLI scans the old way, inside one request.

`move` copies the files under `--prefix` to another source under the same keys,
a page at a time. A file the target already holds at the same size is skipped,
so a stopped move resumes by running it again; `--delete-source` deletes each
file from the source once the target holds it, and is refused when the two
sources store in the same bucket or directory. Once the move is done, the CLI
lists the source again with a fresh walk and names every file the move did not
move: with `--delete-source`, any file still in the source; without it, any file
the target holds no copy of the same size of. It exits 1 when there is one, and
running the same move again picks it up. `--json` prints them as `notMoved`. Reading a scan's
report needs `database:read`. Starting a scan, deleting and moving need
`database:write`, which the service key holds.

### `corabase skills install`

Install the Corabase reference skills for your AI coding assistants — every `--agent` above:

```bash
corabase skills install
corabase skills install --agent claude,cursor
corabase skills install --agent all
corabase skills --hooks
```

See [Agent Skills](/docs/ai/skills) for the full list and where files are written.

`--hooks` installs the Claude Code guardrail `corabase init` ships with every
project: `.claude/hooks/post-edit-collection.sh`, registered as a `PostToolUse`
hook in `.claude/settings.json`, which runs `corabase verify --quiet` after each edit
under `backend/schema/` or `frontend/src/cms/` and hands any problem back to the agent. Existing
settings and hooks are kept. `corabase skills --hooks` installs the hook alone.

### `corabase telemetry`

Anonymous usage sharing, off until you say yes. An interactive `corabase init`
asks at the end, and the prompt defaults to no, so nothing is shared unless you
answer yes. The answer is per machine (`~/.rebase/telemetry.json`): after a yes
`init` never asks again, and after a no the next `init` asks again. Each
checkout gets a random project id, kept in its gitignored
`.rebase/telemetry-project.json`.

```bash
corabase telemetry status
corabase telemetry show
corabase telemetry enable
corabase telemetry disable
```

`status` prints the current setting, `show` prints exactly what would be sent —
whether or not sharing is on, so you can read the payload before deciding — and
the other two change it. If you never ran `init`, nothing was ever collected.

## Next Steps

- **[Schema Generation](/docs/cli/schema/#production-workflow)** — The migration workflow, from a table edit to production
- **[Schema as Code](/docs/architecture/schema-as-code)** — How schema generation works
- **[Quickstart](/docs/getting-started/quickstart)** — Get started
