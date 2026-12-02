---
title: Scripts and the Console
sidebar_label: Scripts and the Console
description: Open a project's data from a script, a test or a REPL with openCorabase, or from the terminal with cora console. No server, no schema changes.
---

## Overview

To look at some rows, fix one, try a filter or check what a policy lets a user
see, you should not have to start a server. Corabase gives you the project's data
as an object, in two places:

- **`cora console`**, a Node REPL in your terminal with the project open;
- **`openCorabase`**, the same object in a script or a test of your own.

Both open the database without changing it: no table, role, trigger or
function is created. A script's `close()` ends what `openCorabase` opened. On the
managed development database, `cora console` starts that database when it is
not running and leaves it running afterwards, as the `cora db` commands do;
`cora db stop` stops it. The object has the
vocabulary a [custom function](/docs/backend/custom-functions/) gets from the
server, `dataAsAdmin` and `sql`, so a snippet moves between a function, a script
and the console unchanged.

## `cora console`
<span class="since-badge" data-since="0.42">Since 0.42</span>

Run it in your project:

```bash
cora console
```

```text
> const { data } = await corabase.dataAsAdmin.posts.find({ limit: 3 })
> data.map(p => p.title)
[ 'Draft', 'Second post', 'Hello' ]
> const ada = await corabase.withAuth({ uid: "ada", roles: ["user"] })
> (await ada.data.posts.find({ limit: 3 })).data.length
3
```

Two names are in scope, and top-level `await` works:

| Name | What it is |
|---|---|
| `corabase` | What [`openCorabase`](#opencorabase) returns: `dataAsAdmin`, `sql`, `withAuth(user)` and `close()` |
| `tables` | The descriptors of the tables the project serves, loaded from `backend/schema` the way `cora db push` loads them (`corabase.tables`) |

The console opens the project the way `cora db push` does: the same `.env`,
the same database, and the same tables, from `backend/schema`. It also loads
the global `hooks` from `backend/hooks.ts`, so its writes run the same hooks as
a server write. A project on the managed
development database gets it started first. The history of what you typed is
kept in `.corabase/console_history`, which the scaffold's `.gitignore` already
leaves out.

Input piped in runs one line at a time, each after the previous line's `await`
has settled, so the transcript above works as
`printf '…\n…\n' | cora console`. Anything after `.exit` is ignored, and
values are coloured only on a terminal. Everything the console logs goes to
stderr.

### One snippet: `--eval`

`cora console -e "<code>"` runs one piece of code instead of the REPL. An
expression's value, or a function body's `return`, is awaited and printed as
JSON on stdout, so the output can be piped:

```bash
cora console -e "corabase.dataAsAdmin.posts.find({ limit: 5 })"
cora console -e "corabase.sql('select count(*) from posts')" | jq .
cora console -e "const u = await corabase.withAuth({ uid: 'u1', roles: ['user'] }); return (await u.data.posts.find()).data"
```

Everything the console logs, whatever `LOG_LEVEL` says, goes to stderr, so
stdout holds the result and nothing else. A snippet that throws prints the error
on stderr and exits `1`.

A database the
console cannot open is reported once, and it exits `1`: the "Cannot connect to
PostgreSQL" banner the `db` commands print, or, on the managed development
database, that it has no free connection. That database accepts only a few
connections at a time and a running `cora dev` holds some, so close another
client or stop `cora dev` and run it again.

### Options

| Flag | What it does |
|---|---|
| `--eval`, `-e` | Run this code instead of the REPL, print its awaited result as JSON, and exit 1 if it throws |
| `--schema-dir` | The schema directory, if not the project's own (`backend/schema`, or the `tables` key of `corabase.json`) |
| `--database-url` | Open this database instead of the project's |
| `--docker` | Use the database from docker compose, starting it if needed |

## `openCorabase`
<span class="since-badge" data-since="0.42">Since 0.42</span>

`openCorabase` from `@corabase/server-postgres` is what the console calls. Use
it in a script, a seed, a data fix or a test. In a scaffolded project, put the
script under `backend/`, say `backend/scripts/publish-drafts.ts`: the backend
workspace is the one that depends on `@corabase/server-postgres`, and a script
in the root `scripts/` folder cannot import it.

`openCorabase` takes the project's tables compiled: `compileSchema` from
`@corabase/common` turns the `defineTable` results into the tables the driver
runs on, hooks included. Put that in one module the scripts share,
`backend/scripts/tables.ts`, after adding `@corabase/common` to
`backend/package.json`:

```typescript no-verify
import { compileSchema } from "@corabase/common";
import * as schema from "../schema";

// Every table the index exports, and the defaultRls its "inherit" tables take.
export const tables = compileSchema(
    [schema.users, schema.posts, schema.authors, schema.tags],
    { defaultRls: schema.defaultRls }
);
```

Pass the global hooks `backend/hooks.ts` exports as `hooks`, and a script's
writes run them as a server write does; without them, a global `beforeSave`
that stamps a tenant or writes an audit row runs on no script write. Leave
`tables` out and `openCorabase` reads the tables from the database, as a server
with no `backend/schema` does. `cora console` loads both for you.

```typescript
import { openCorabase } from "@corabase/server-postgres";
import { tables } from "./tables";

const corabase = await openCorabase({ databaseUrl: process.env.DATABASE_URL!, tables });

const { data: drafts } = await corabase.dataAsAdmin.posts.find({ where: { status: ["==", "draft"] } });
console.log(`${drafts.length} drafts`);
for (const draft of drafts) {
    await corabase.dataAsAdmin.posts.update(String(draft.id), { status: "published" });
}

await corabase.close();
```

Run it from `backend/`. `cora db url` prints the URL of the database the
project uses, the managed development one included:

```bash
cd backend
DATABASE_URL="$(pnpm exec cora db url)" pnpm exec tsx scripts/publish-drafts.ts
```

| Member | What it does |
|---|---|
| `dataAsAdmin` | Every table, read and written as the server's service identity (`{ uid: "service", roles: ["admin"] }`): admin, and still evaluated by your RLS policies, exactly like `corabase.dataAsAdmin` in a function |
| `sql(query, { params })` | Raw SQL on the owner connection, with the same calling convention as `corabase.sql` in a function. It runs on the one data source opened: `{ database }` naming any other is refused |
| `withAuth(user)` | Resolves to `{ data }`: the tables as that user sees them. Every read and write runs as them, filtered by row-level security, as an HTTP request from that user would be |
| `tables` | The descriptors of the tables it serves: the ones it was given, or the ones the database described |
| `close()` | Ends the connection pool `openCorabase` created. Safe to call twice |

Its options:

| Option | What it does |
|---|---|
| `databaseUrl` | The database to open. `openCorabase` creates the pool and `close()` ends it |
| `connection` | A Drizzle connection you already hold (`createPostgresDatabaseConnection(url).db`), instead of `databaseUrl`. It stays yours: `close()` leaves it open |
| `tables` | The project's tables, compiled with `compileSchema` (see above). Absent or empty reads them from the database instead, as a server with no `backend/schema` does, and serves them read-only |
| `pool` | Pool settings, with `databaseUrl` |
| `dataSourceKey` | The database these tables are served from. Default `(default)` |
| `hooks` | The project's global hooks: the `hooks` `backend/hooks.ts` exports, which the server runs ahead of every table's own. Pass them here and a script write runs them too. `cora console` does this for you |

`openCorabase` reads no environment variable. The `DATABASE_URL` above is read by
your script, and settings such as `CORABASE_DB_POOL_MAX` or `REALTIME_CDC` change
nothing here.

Opening logs
nothing at `info`, so a script's stdout holds what the script prints, and
`tsx scripts/report.ts > report.json` writes only its JSON. Warnings and errors
go to stderr in development. The note on how requests are isolated (`RLS
enforcement active`) is logged at `debug`; a server's boot still prints it at
`info`. A database it cannot reach rejects the open with one error,
`Cannot connect to PostgreSQL at <host>:<port>: <reason>.`, and logs nothing:
what to print is the script's call.

Its accessors are typed by the `Database` that `cora generate-sdk --register`
registers, as a function's `corabase` is, so a misspelled table, field or
enum value in a script is a type error. The scaffold's `backend/tsconfig.json`
includes `scripts/`, so `tsc --noEmit` in `backend/` reports it. Without a registration, name it per call
with `openCorabase<Database>({ … })`; `OpenedCorabase<Database>` is the type to give
a helper that takes one. With neither, rows are untyped, which is why the first
example converts `draft.id` with `String()`.

### Checking what a user can see

`withAuth` is the quickest way to test a security rule against real data. The
blog scaffold, `cora init`'s default, declares rules on `posts` itself: a
signed-in user without a role reads published posts and no drafts, and only an
admin writes one. (The other tables say `rls: "inherit"` and take the
`defaultRls` in `backend/schema/index.ts`.) This checks both halves, as
`backend/scripts/ada-check.ts`:

```typescript
import { openCorabase } from "@corabase/server-postgres";
import { tables } from "./tables";

const corabase = await openCorabase({ databaseUrl: process.env.DATABASE_URL!, tables });
const ada = await corabase.withAuth({ uid: "ada", roles: ["user"] });

// A signed-in user reads published posts, and no drafts…
const { data: seen } = await ada.data.posts.find();
console.log(seen.every(post => post.status === "published"));

// …and writing one is refused: only an admin may.
const refused = await ada.data.posts.create({ title: "Not an admin" }).then(() => false, () => true);
console.log(refused);

// SQL as Ada runs under the same policies: her rows, read-only unless { write: true }.
const counted = await ada.sql("SELECT count(*)::int AS n FROM posts");
console.log(Number(counted[0]?.n) === seen.length);

await corabase.close();
```

Run it the way the first script runs, and it prints `true` three times:

```bash
cd backend
DATABASE_URL="$(pnpm exec cora db url)" pnpm exec tsx scripts/ada-check.ts
```

A rule that filters rows by owner is checked the same way: compare each row's
owner field with the `uid` you passed. On the blog scaffold no rule does, and
`authorId` on a post is the id of an author row, not of a user.

A user is `{ uid, roles?, isAnonymous?, claims? }`; `claims` are what
`cora.jwt()` reads in a policy.

`withAuth` runs as the restricted role a server boot creates (`cora_user`).
Against a database no Corabase server has booted on, that role does not exist, and
`withAuth` requests fail with Postgres' unknown-role error rather than run
unfiltered. Run `cora db push`, or boot the server once, first.

### In a test

```typescript
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { openCorabase, type OpenedCorabase } from "@corabase/server-postgres";
import { tables } from "./tables";

let corabase: OpenedCorabase;
before(async () => {
    corabase = await openCorabase({ databaseUrl: process.env.TEST_DATABASE_URL!, tables });
});
after(() => corabase.close());

test("a signed-in user reads published posts only and writes none", async () => {
    const ada = await corabase.withAuth({ uid: "ada", roles: ["user"] });
    const { data: seen } = await ada.data.posts.find();
    assert.ok(seen.every(post => post.status === "published"));
    await assert.rejects(ada.data.posts.create({ title: "Not an admin" }));
});
```

Save it as `backend/scripts/posts.test.ts` and run it from `backend/` with
Node's test runner, pointing `TEST_DATABASE_URL` at a database a Corabase server
has booted on:

```bash
TEST_DATABASE_URL="$(pnpm exec cora db url)" pnpm exec tsx --test scripts/posts.test.ts
```

The same works under Vitest or Jest.

### Tables with history

A write to a table with [`history: true`](/docs/backend/history/) records
its entry the way a server write does. The entry is written in the row's own
transaction, so a write that rolls back leaves no entry. It is recorded as the
identity the write ran as: `service` for `dataAsAdmin`, the user's `uid` under
`withAuth`. Writes from `cora console` are recorded the same way.

`openCorabase` creates nothing to record into. If no backend with history has
booted on the database, the `corabase.entity_history` table is missing. A write to
a table with history is then refused with
[`HISTORY_UNAVAILABLE`](/docs/backend/errors/#data-queries-and-writes) before
any of its hooks run, and the message names what is missing. Reads work as
usual. Boot the backend once with history on (`cora dev` does), and the writes
go through.

Entries are recorded, never pruned. Retention is a server setting a script
cannot see, so the server prunes them as usual: when it next writes the entity,
and in its hourly sweep.

### What it leaves out

`openCorabase` opens the data layer and nothing else. It starts no realtime of its
own, but its writes still reach live queries: the database's change-capture
triggers announce every write, whoever made it, so subscribers on a running
server refetch after a backfill too. Only with `REALTIME_CDC=off` on that server
are they not announced. See
[Database change capture](/docs/backend/realtime-cdc/). Storage, email, auth
administration and your functions are not on it.

Each table's own hooks run on every write, as on the server. The project's
global hooks run only when you pass them as the `callbacks` option.
`cora console` passes them for you: it reads the `hooks` your
`backend/hooks.ts` exports, so a global `beforeSave` runs on its writes too. If
that file cannot be imported (for example, it needs an environment variable the
console was not given), the console prints one line saying global hooks are
off for the session and opens without them.

When a script needs those too, build the backend without serving it:
`createCorabaseBackend({ …, provision: false })` gives you `backend.corabase`, the
full in-process client, with nothing mounted and nothing started. See
[the backend without a server](/docs/backend/custom-server/#the-backend-without-a-server).
To test one table hook without a database at all, call it with
[`createCallContext`](/docs/collections/callbacks/#testing-a-hook).

## Related

- [Custom Server Integration](/docs/backend/custom-server/) — the backend as public pieces
- [CLI reference](/docs/cli/) — every `cora` command
- [Security Rules](/docs/collections/security-rules/) — what `withAuth` is filtered by
