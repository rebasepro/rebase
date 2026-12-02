---
title: Database Commands
sidebar_label: Database Commands
description: The cora db commands — push, generate and migrate, backups and restores, pulling a copy, the connection string, the managed development database, and branches.
---

## Overview

`cora db` is the family of commands that reach the project's database. Each
one works on the database the project resolves, in the order
[Database Branching](/docs/backend/branching/#cli-integration) lists:
`--database-url`, then `DATABASE_URL` in the shell, the branch the checkout is
switched to, `DATABASE_URL` in `.env`, `--docker`, and otherwise the managed
development database `cora dev` starts. `cora db url` prints which one that
is.

`request-role` and `provision` are for a database Corabase does not own outright;
see [Running on an existing or shared database](/docs/deployment/existing-database/).
`push`, `generate` and `migrate` are described in depth on
[Schema Generation](/docs/cli/schema/), and every other command is in the
[CLI reference](/docs/cli/).

## Commands

### `cora db push`

Push schema changes directly to the database (development only):

```bash
cora db push
```

`--database-url <url>` names the database, and `--docker` the compose one, started
if needed. `generate`, `migrate`, `branch`, `backup` and `restore` take both too.

It leaves alone what your table declarations do not describe: other tables and
views, indexes you wrote, and the CHECK and EXCLUDE constraints on a declared
table, which a declaration cannot express. See
[`cora db push`](/docs/cli/schema/#cora-db-push) for what it applies and
what it stops before.

The SQL a table declaration cannot say (functions, triggers, CHECK
constraints, grants) goes in `backend/sql/*.sql`. The push applies those files
in name order, after the tables and views and before the policies, so a policy
may call a function a file defines. Each file is recorded by name and hash in
`corabase.sql_files` and runs again only when it changes, in its own transaction:
a file that fails is rolled back and stops the push. Write files that are safe
to run again (`CREATE OR REPLACE FUNCTION`, `DROP TRIGGER IF EXISTS` before
`CREATE TRIGGER`). A file whose name starts with `_` is a draft and is not
applied. Removing a file undoes nothing it did. `--dry-run` lists the files it
would apply.

A deploy applies the same files: `cora build` carries them in the bundle, and
the server's boot runs each new or changed one after the tables and auth and
before the policies, recorded in the same `corabase.sql_files`. Each file's
transaction takes one advisory lock first, so several instances starting
together, or a push during a deploy, run each file once. A file may run for
15 minutes. A file that fails stops the boot and names the file. `cora dev` applies them at boot too. An
application that builds its own backend names the directory with
`createPostgresAdapter({ sqlDir: "backend/sql" })`. Nothing is applied with
`CORABASE_PROVISION=false` or `CORABASE_MIGRATE_ON_BOOT=none`.

:::caution
`db push` modifies the database directly without migration files. Use `db generate` + `db migrate` for production.
:::

### `cora db generate`

Generate SQL migration files from schema changes:

```bash
cora db generate
```

Creates timestamped migration files in `backend/drizzle/migrations/` that can be reviewed and committed.

### `cora db migrate`

Run pending database migrations:

```bash
cora db migrate
```

Applies all unapplied migrations to the database.

On a database that has already booted, the first migration creates tables boot
already made, so the first `db migrate` there stops before it runs anything and
prints the baseline to run. Record that migration as applied instead, once:

```bash
cora db migrate --baseline <version>
```

The version is the numeric prefix of the migration file; `db generate` prints the
command with it filled in. See
[`--baseline`](/docs/cli/schema/#cora-db-migrate) for a database that already
records migrations.

After that, `db migrate` applies what boot has not, and on a database
`cora dev` serves that is less than it looks. Boot adds each new table,
column and enum value as soon as a table's declaration changes, so by the time
`db generate` writes the migration that adds a column, the column is already
there: that `db migrate` stops on `already exists` again and names the
`--baseline <version>` that records it. Every new property means another
baseline. Record a migration only when boot made every change in it. One that
also drops, renames or narrows something holds statements boot never runs, and
recording it skips them. In development, `cora db push` is the command that
changes the schema; keep `db generate` and `db migrate` for a database boot has
not already changed.

### `cora db backup` / `backups` / `restore`

```bash
cora db backup --out ./backups        # or s3://bucket/prefix, gs://bucket/prefix
cora db backups list                  # list what is stored
cora db restore ./backups/<file>.dump --yes
```

`backup` runs `pg_dump`; `restore` runs `pg_restore` and, being destructive,
asks for a typed `yes` on a terminal, or takes `--yes`; with no terminal and no
`--yes` it refuses and says to pass it.
Into a database
that already holds what the backup creates, `restore` needs `--clean`. Without
it, it refuses before anything is applied, the cluster roles included, and
names the objects in the way and both ways round them: `--clean`, or
`--create-db --target-db <new name>`.
With `--clean`
the restore is one transaction: it drops the backup's schemas with everything
in them, restores, and commits only once the whole restore has succeeded, so a
failure leaves the database as it was. Before asking, it names what it drops
that the backup does not hold. It runs `psql`, which ships with `pg_restore`.
`restore` refuses
the managed development database: a backup carries its rows as COPY data, which
it cannot receive.
Restore into Postgres in Docker (`cora db restore <dump> --docker --clean --yes`),
then `cora db pull --from "$(cora db url --docker)" --yes` copies it into
the managed database. A backup of the managed database leaves it as it was.
Relative paths,
and the default `./backups`, resolve against the directory you run `cora`
from, so the three lines above meet in one directory; an option a command does
not take is refused before anything runs.
The dump and its roles file are readable by you only (0600), and
against a database that is not running, `backup` and `restore` print the
banner `db push` does.
Scheduling, the roles file that travels with each dump, and the restore procedure are in [Backups and restore](/docs/deployment/backups/).

### `cora db pull`

Copy another database into the local development one:

```bash
cora db pull --from postgres://…  [--anonymize]
```

`--from` takes a `postgres://` or `postgresql://` URL, or libpq's
`host=… port=… dbname=…` pairs quoted as one argument. Anything else is refused
before anything is read or started, without repeating the value.

`--anonymize` replaces personal fields on the way in, so a production copy can be
worked on locally without carrying real customer data onto a laptop. It matches
columns by name and is best-effort. A bare `name` column is replaced only on a
table of people: one called `users`, `authors`, `customers` or the like, or any
table that also holds an email address column.
A column under a unique index gets a distinct value per row, and the pass is one
transaction: if it fails, the tables it would have rewritten are emptied and
named, and the command exits 1.

A flag `pull`
does not take is refused before anything is read or copied, naming the one it
was probably meant to be: `--anonymise` answers "did you mean --anonymize?" and
exits 1.
On `pull` and on every other command, a switch given a value reads it:
`--anonymize=true` or `=1` turns it on, `--anonymize=false` or `=0` leaves it off,
and any other value is refused.

`pg_dump` strips privileges, so the copy would arrive with the source's RLS
policies and none of the grants behind them — every read as `cora_user` failing
with `permission denied`. The pull re-provisions the app role afterwards, using
the same routine boot and `cora db push` use, so Corabase's internal tables stay
revoked as they should be.

The target is always this project's local development database and cannot be
chosen: `--database-url` is refused rather than accepted, so there is no way to
spell "pull into production". `--from` is the only direction.

A pull replaces
the local database's contents: it empties each schema it copies first, so a
table that exists only locally does not survive it. Into the managed development
database the rows travel as `INSERT` statements, which it takes where `COPY`
would stop it. It takes a dump in UTF8 only: a pull from a database in another
encoding, LATIN1 say, is refused before anything is emptied. Pull that one into
Postgres in Docker (`cora db pull --docker` with the same `--from`), or into a
Postgres that `DATABASE_URL` names.

### `cora db url`

Print the connection string this project is using, and nothing else, so it
pipes:

```bash
cora db url
psql "$(cora db url)"
```

The managed development database is the case that needs this: `.env` leaves
`DATABASE_URL` commented out on purpose, and the port is derived from the
project path, so nothing on disk names it.
It keeps that
port across a stop and a start, unless something else has taken it. When you have set a `DATABASE_URL`
of your own, that is what this prints — the resolution order is the same one
every other command follows. It starts the managed database if it is not
already running.

After
`cora dev --docker`, `db url` and the other commands use that Docker database
(and say so on stderr) until a `cora dev` runs without the flag. The choice is
kept in `.corabase/dev-database.json` and ranks where `--docker` does, below every
connection string. A `--docker` you type that a connection string outranks
starts no container: one line on stderr says it was ignored, names what won,
and says how to reach Docker instead. A `cora dev --docker` outranked that
way keeps the remembered choice as it was, so once the connection string is
gone the commands follow Docker again.

`cora init`
gives each project its own compose port, from 5433–5632 by the project's path,
and `--docker` checks that what answers on it is this project's `db` container.
When another container or a Postgres outside Docker holds the port, it stops and
names it rather than logging in to someone else's database. To move the
project, change the host port of the `db` service in `docker-compose.yml`, and
`DATABASE_URL` if `.env` sets one.

### `cora db stop` / `cora db reset`

For the managed development database only:

```bash
cora db stop     # stop it; the data is kept
cora db reset    # delete it and start over
```

It belongs to the project, not to the command that started it, so stopping
`cora dev` leaves it running for the other commands. After 30 minutes with
nothing connected it stops itself, and the next command that needs it starts it
again. `cora dev`
says so as it stops, with how to stop the database now.

`db stop` under a
running `cora dev` says that its backend cannot reach the database until it
is back. The next command that needs it, `cora db url` for one, starts it on
the same port, and the backend reconnects without a restart.

### `cora db request-role migrate`

Move this database's requests from one Postgres role to another:

```bash
cora db request-role migrate --to <role[,role]> [--dry-run] [--yes]
```

Requests run as `cora_user` unless the project names another role
(`CORABASE_RLS_REQUEST_ROLE`, or `rls.requestRole`). A role belongs to the whole
cluster, so projects that share one should each have their own. The first
provisioning boot records the role in the database, and a later boot
configured with another role refuses to start until the database is moved.

The command moves from the role the database recorded, or `cora_user`. In
one transaction it creates the new role if it is missing, lets the connection
switch to it, re-issues in this database only every grant the old role holds,
re-points policies that name it, and records the new role. The old role is
left as it is, because another database on the cluster may use it. Afterwards
it prints the `REVOKE` statements that take the old role's grants back here,
to run once nothing needs them.

`--dry-run` prints the statements and the `REVOKE`s and changes nothing. On a
terminal it asks first; with no terminal it refuses without `--yes`. Then set
`CORABASE_RLS_REQUEST_ROLE` to the new role on every server that uses the
database. See [Running on an existing or shared database](/docs/deployment/existing-database/).

### `cora db schema-rename`

<span class="since-badge" data-since="0.42">Since 0.42</span> Bring a database to the current layout on its own — the pre-0.40 `rebase`
schema to `cora`, and the tables from `cora` to `corabase` — or back, one step
per run:

```bash
cora db schema-rename [--revert] [--yes] [--database-url <url>]
```

A provisioning boot, `cora db push` and `cora db migrate` already make the moves
the first time they meet a database; this is the same thing for a deployment
whose servers do not provision (`CORABASE_PROVISION=false`), or whose connection
role may not. Each move runs in one transaction. The `rebase` → `cora` move
builds the `rebase` compatibility schema, after checking that `cora_user` exists
or can be created. The table move moves every table, view, sequence and type to
`corabase`, rewrites the function bodies that named them as `cora.<table>`, and
leaves a view `cora.<table>` per table. When the role may not do it, it refuses
before changing anything and prints the SQL for an owner to run. On a database
already on the current layout it only brings the compatibility names up to date.

`--revert` is the way back, one step per run. From the current layout it drops
the `cora.<table>` views (refused, naming them, if anything of yours depends on
one), moves the tables back to `cora`, rewrites the function bodies, lowers the
auth schema stamp to 3 and drops `corabase`: the layout of 0.41. Run again, for
a rollback to 0.39, it drops the `rebase` compatibility schema, renames `cora` to
`rebase`, lowers the stamp to 2 and puts back the request roles the previous
release recorded. Stop every newer server first — one started afterwards moves
the database forward again. On a terminal it asks first; with no terminal it
refuses without `--yes`. See [Upgrading 0.41 → next](/docs/upgrading/0-41-to-next/)
and [Upgrading 0.39 → 0.40](/docs/upgrading/0-39-to-0-40/).

### `cora db provision --print`

<span class="since-badge" data-since="0.42">Since 0.42</span> Print the SQL that sets up the request role(s) for this database, for a
database administrator to run:

```bash
cora db provision --print > request-role.sql
```

For each request role it prints the statements that create the role, give the
connection role the right to switch to it, and, under the default
`grants: "schema"`, grant it the `public`, `corabase` and `cora` schemas. The roles are
`CORABASE_RLS_REQUEST_ROLE` when it is set, else the ones a boot recorded in the
database, else `cora_user`. The explanation is written as SQL comments, so
the output runs as it is. It reads the connection role and runs nothing else.
`--print` is required. Pair it with `CORABASE_RLS_PROVISION_ROLE=never` when roles
are created by a DBA or by infrastructure code.

### `cora db branch`

<span class="since-badge" data-since="0.42">Since 0.42</span>

```bash
cora db branch create <name>
cora db branch list
cora db branch info <name>
cora db branch diff <name> [--json] [--sample-limit <n>]
cora db branch switch <name>     # work on it; every later command follows
cora db branch switch            # say which branch you are on
cora db branch switch --off      # back to the main database
cora db branch delete <name>
cora db branch prune [--older-than 14d] [--include-dev-diff]
```

PostgreSQL will not copy or drop a database anything else is connected to, and
the usual "anything else" is your own `cora dev`. `create` and `delete` name
what is holding the database open; `--force` disconnects those sessions first.

Every branch is a full copy on disk, so they need clearing out. `prune` removes
three things: an entry whose database was dropped outside Corabase, a branch
database whose entry was never written, and — only with `--older-than` — branches
past an age you name. It asks before removing anything unless you pass `--yes`.
With no terminal to ask on, such as in CI, it removes nothing, says to
pass `--yes`, and exits 1.
`list` and `info` only read: a database no branch was made on has none, and
they create no `corabase` schema there.

`diff` shows what a branch changed against the database it was made from:
tables, columns, constraints, indexes, triggers, RLS policies, enum types,
views and functions added, dropped or altered, and per table the rows it
inserted, updated and deleted. Rows the parent changed on its own since
are counted apart, and rows both changed are conflicts. `--json` prints the
whole diff, with up to `--sample-limit` rows a table (default 100). It reads
both databases and changes neither; merging is in Studio — see
[Reviewing and merging a branch](/docs/backend/branching/#reviewing-and-merging-a-branch).

`switch` records the branch in `.corabase/branch.json` and never edits `.env`. It
takes precedence over `DATABASE_URL` in `.env` and loses to `--database-url` or a
`DATABASE_URL` in the shell, so a flag on the command line always outranks a
switch made earlier. `delete` refuses the branch you are on, since every command
in the checkout, the delete included, is pointed at it: `switch --off` first,
then delete it. The whole workflow is on [Database Branching](/docs/backend/branching/).

#### `cora db branch merge`

```bash
cora db branch merge <name> [--on-conflict abort|branch|target] [--skip-blocked] [--yes]
```

Writes the rows a branch inserted, updated and deleted onto the database it was made from. It prints the diff first and asks, then merges exactly that diff: the merge names the diff's fingerprint, so a parent that changed since is refused rather than merged. `--on-conflict` decides a row both sides changed — `abort` (the default) writes nothing, `branch` takes the branch's row, `target` keeps the parent's — and `--skip-blocked` merges the tables that can be and skips the rest. Schema and policy changes are never merged: migrations carry those. `delete` asks first too, and `--yes` answers both for a script.

:::note[On the managed development database]
`push`, `generate` and `migrate` work here as on any database.
`push` and `generate` plan their work with Atlas, which needs a second
empty database to compare against — and the managed PGlite serves exactly one. So
on the managed database each of them starts a second, throwaway PGlite in memory
for Atlas, and stops it when the command ends. That is how a column is dropped,
renamed or narrowed there: `cora dev` only ever adds. The destructive gate is the
same as everywhere. To have Atlas plan against an empty database of your own
instead, set `CORABASE_ATLAS_DEV_URL` to it; Corabase neither creates nor drops a
database named that way. Off the managed database, `cora` starts the same throwaway
PGlite whenever the role may not create Atlas's `<db>_dev_diff`, as on most managed
hosts and on Corabase Cloud.

`branch` is refused there. `CREATE DATABASE ... TEMPLATE`
against PGlite writes a catalog entry and copies nothing, so the branch would
resolve to the database it was cloned from — every write you meant to sandbox
would land in your development database. `cora dev --docker` gives you a real
server that branches work against.
:::

## Related

- [CLI reference](/docs/cli/) — every other `cora` command
- [Schema Generation](/docs/cli/schema/) — `db push`, `db generate`, `db migrate` and `db branch` in depth
- [Backups and restore](/docs/deployment/backups/) — scheduling, the roles file, restoring
- [Database Branching](/docs/backend/branching/) — how a branch is made, and what it costs
- [Running on an existing or shared database](/docs/deployment/existing-database/) — the request role, its settings, and `cora doctor --database`
- [Scripts and the Console](/docs/backend/scripts/) — the same database from a script or a REPL
