# @corabase/cli

Developer CLI for [Corabase](https://corabase.dev), the open-source Postgres BaaS — scaffold, run, migrate and deploy Corabase projects.

## Installation

```bash
pnpm add -g @corabase/cli
```

ESM-only: `"type": "module"` with no CommonJS build, so it is loaded with
`import`. It needs Node `>=22.22.0` (its `engines` floor), where `require()`
of it resolves too: Node has supported `require(esm)` since 22.12.

The CLI is also bundled with every Corabase project as a local dependency.

## Commands

| Command | Description |
|---------|-------------|
| `cora init` | Scaffold a new Corabase project |
| `cora dev` | Start the development server (backend + frontend) |
| `cora build` | Build the apps declared in `corabase.json` into a bundle |
| `cora normalize-imports` | Complete compiled output's relative imports for Node ESM |
| `cora start` | Run the built bundle, as a deployment does, in the `NODE_ENV` you set |
| `cora apps list` | Show the apps this repository declares |
| `cora schema generate` | Generate the Drizzle schema from the tables in `backend/schema` |
| `cora schema introspect` | Write `defineTable` files in `backend/schema` from an existing database |
| `cora schema stale` | Report generated schema files the tables have moved past |
| `cora db push` | Apply schema directly to database (dev). Previews the plan and refuses destructive changes (e.g. dropped columns) unless confirmed interactively or run with `--allow-destructive`. |
| `cora db generate` | Generate SQL migration files |
| `cora db migrate` | Run pending migrations |
| `cora db pull` | Copy another database into local development |
| `cora db branch` | Create, list, switch and delete database branches |
| `cora db stop` | Stop the managed development database (data is kept) |
| `cora db reset` | Delete the managed development database and start over |
| `cora generate-sdk` | Generate a typed TypeScript SDK from the tables |
| `cora migrate` | `collections-to-tables`: move a project from `config/collections` to `backend/schema`, SQL-checked; `sdk-calls`: rewrite its SDK calls |
| `cora auth reset-password` | Reset a user's password |
| `cora api-keys list \| get \| create \| revoke \| scopes` | Manage service API keys and the scopes they hold |
| `cora doctor` | Detect schema drift between the tables, the Drizzle schema, and the database |
| `cora verify` | Check the tables, RLS coverage and migration freshness in one fast pass (`--json` for agents, `--live` for the database) |
| `cora status` | Show every resource this project declares and whether its variables are set |
| `cora resources` | List the databases, buckets and topics this project declares |
| `cora eject` | Own the server process and the image (one-way) |
| `cora skills install` | Install Corabase agent skills for your AI coding assistant (`--hooks`: the Claude Code `cora verify` hook) |
| `cora telemetry` | Anonymous usage sharing (opt-in, off by default) |
| `cora cloud <command>` | Manage your apps on Corabase Cloud (auth, deploy, databases, …) |

Run `cora --help` or `cora <command> --help` for detailed usage.

## Corabase Cloud

`cora cloud` talks to the hosted control plane (default `https://app.corabase.dev`,
override with `--url` or `CORABASE_CLOUD_URL`). Sign in once — credentials are stored
in `~/.rebase/credentials.json`, keyed per host — then link a directory to a project
so deploy/logs/status need no flags.

```bash
cora cloud login                 # sign in (stores a session)
cora cloud link                  # pick a project → writes .rebase/cloud.json
cora cloud deploy                # deploy the linked project + stream build logs
cora cloud logs --runtime        # tail runtime logs
cora cloud status                # project status at a glance
```

| Group | Commands |
|-------|----------|
| Auth | `login`, `logout`, `whoami`, `tokens list \| create \| revoke` |
| Link/context | `link`, `unlink`, `use [org]`, `open` |
| Projects | `projects list \| create \| info \| delete` |
| Deploy/observe | `deploy`, `logs [--runtime] [-f]`, `status`, `metrics` |
| Organizations | `orgs list \| create \| members` |
| Databases | `db list \| create \| test`, `db backup list \| create \| restore` |
| Resources | `webhooks list \| create \| delete`, `storage`, `clusters`, `billing [checkout]` |

Most commands act on the linked project unless you pass `--project <id>`.
Run `cora cloud --help` for the full list.

### Tokens for CI and agents

A token acts as your account, narrowed to what it was created for on one project.
Create it from a signed-in terminal, then hand it to CI as `CORABASE_TOKEN` — every
`cora cloud` command uses it instead of a login, and never reads or writes the
stored session:

```bash
cora cloud tokens create --project shop --can deploy,logs --expires-in 90
# → export CORABASE_TOKEN=rk_live_…   (shown once)
CORABASE_TOKEN=rk_live_… cora cloud deploy --project shop
```

`--can` takes `deploy`, `logs`, `env`, `database` and `backups`. A token cannot
create, list or revoke tokens, and none can restore a backup.

## Quick Start

```bash
pnpm dlx @corabase/cli init my-app
cd my-app
pnpm install
pnpm run dev
```

That is the whole first run. With no `DATABASE_URL` set, `cora dev` starts a
managed PostgreSQL (PGlite) in the project directory, generates the Drizzle
schema from your tables, and creates them at boot — no database to
install and no schema step.

Two commands worth knowing straight after:

```bash
cora status           # every resource, and whether its variables are set
cora skills install   # Corabase skills for your AI coding assistant
```

## Related Packages

| Package | Role |
|---------|------|
| `@corabase/server` | Backend framework used by `dev` and `start` |
| `@corabase/server-postgres` | PostgreSQL driver used by schema/db commands |
| `@corabase/codegen` | Powers `generate-sdk` |
| `@corabase/types` | Shared type definitions |
