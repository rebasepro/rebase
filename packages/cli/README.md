# @rebasepro/cli

Developer CLI for [Corabase](https://corabase.dev), the open-source Postgres BaaS — scaffold, run, migrate and deploy Corabase projects.

## Installation

```bash
pnpm add -g @rebasepro/cli
```

ESM-only: `"type": "module"` with no CommonJS build, so it is loaded with
`import`. It needs Node `>=22.22.0` (its `engines` floor), where `require()`
of it resolves too: Node has supported `require(esm)` since 22.12.

The CLI is also bundled with every Corabase project as a local dependency.

## Commands

| Command | Description |
|---------|-------------|
| `rebase init` | Scaffold a new Corabase project |
| `rebase dev` | Start the development server (backend + frontend) |
| `rebase build` | Build the apps declared in `rebase.json` into a bundle |
| `rebase normalize-imports` | Complete compiled output's relative imports for Node ESM |
| `rebase start` | Run the built bundle, as a deployment does, in the `NODE_ENV` you set |
| `rebase apps list` | Show the apps this repository declares |
| `rebase schema generate` | Generate the Drizzle schema from the tables in `backend/schema` |
| `rebase schema introspect` | Write `defineTable` files in `backend/schema` from an existing database |
| `rebase schema stale` | Report generated schema files the tables have moved past |
| `rebase db push` | Apply schema directly to database (dev). Previews the plan and refuses destructive changes (e.g. dropped columns) unless confirmed interactively or run with `--allow-destructive`. |
| `rebase db generate` | Generate SQL migration files |
| `rebase db migrate` | Run pending migrations |
| `rebase db pull` | Copy another database into local development |
| `rebase db branch` | Create, list, switch and delete database branches |
| `rebase db stop` | Stop the managed development database (data is kept) |
| `rebase db reset` | Delete the managed development database and start over |
| `rebase generate-sdk` | Generate a typed TypeScript SDK from the tables |
| `rebase migrate` | `collections-to-tables`: move a project from `config/collections` to `backend/schema`, SQL-checked; `sdk-calls`: rewrite its SDK calls |
| `rebase auth reset-password` | Reset a user's password |
| `rebase api-keys list \| get \| create \| revoke \| scopes` | Manage service API keys and the scopes they hold |
| `rebase doctor` | Detect schema drift between the tables, the Drizzle schema, and the database |
| `rebase verify` | Check the tables, RLS coverage and migration freshness in one fast pass (`--json` for agents, `--live` for the database) |
| `rebase status` | Show every resource this project declares and whether its variables are set |
| `rebase resources` | List the databases, buckets and topics this project declares |
| `rebase eject` | Own the server process and the image (one-way) |
| `rebase skills install` | Install Corabase agent skills for your AI coding assistant (`--hooks`: the Claude Code `rebase verify` hook) |
| `rebase telemetry` | Anonymous usage sharing (opt-in, off by default) |
| `rebase cloud <command>` | Manage your apps on Corabase Cloud (auth, deploy, databases, …) |

Run `rebase --help` or `rebase <command> --help` for detailed usage.

## Corabase Cloud

`rebase cloud` talks to the hosted control plane (default `https://app.corabase.dev`,
override with `--url` or `REBASE_CLOUD_URL`). Sign in once — credentials are stored
in `~/.rebase/credentials.json`, keyed per host — then link a directory to a project
so deploy/logs/status need no flags.

```bash
rebase cloud login                 # sign in (stores a session)
rebase cloud link                  # pick a project → writes .rebase/cloud.json
rebase cloud deploy                # deploy the linked project + stream build logs
rebase cloud logs --runtime        # tail runtime logs
rebase cloud status                # project status at a glance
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
Run `rebase cloud --help` for the full list.

### Tokens for CI and agents

A token acts as your account, narrowed to what it was created for on one project.
Create it from a signed-in terminal, then hand it to CI as `REBASE_TOKEN` — every
`rebase cloud` command uses it instead of a login, and never reads or writes the
stored session:

```bash
rebase cloud tokens create --project shop --can deploy,logs --expires-in 90
# → export REBASE_TOKEN=rk_live_…   (shown once)
REBASE_TOKEN=rk_live_… rebase cloud deploy --project shop
```

`--can` takes `deploy`, `logs`, `env`, `database` and `backups`. A token cannot
create, list or revoke tokens, and none can restore a backup.

## Quick Start

```bash
pnpm dlx @rebasepro/cli init my-app
cd my-app
pnpm install
pnpm run dev
```

That is the whole first run. With no `DATABASE_URL` set, `rebase dev` starts a
managed PostgreSQL (PGlite) in the project directory, generates the Drizzle
schema from your tables, and creates them at boot — no database to
install and no schema step.

Two commands worth knowing straight after:

```bash
rebase status           # every resource, and whether its variables are set
rebase skills install   # Corabase skills for your AI coding assistant
```

## Related Packages

| Package | Role |
|---------|------|
| `@rebasepro/server` | Backend framework used by `dev` and `start` |
| `@rebasepro/server-postgres` | PostgreSQL driver used by schema/db commands |
| `@rebasepro/codegen` | Powers `generate-sdk` |
| `@rebasepro/types` | Shared type definitions |
