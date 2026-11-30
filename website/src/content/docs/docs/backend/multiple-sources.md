---
title: Multiple Databases and Buckets
sidebar_label: Multiple Sources
description: Route tables to different databases and storage columns to different buckets, and configure each one from the environment.
---

## Overview

A project is not limited to one database and one bucket. Every named thing a
project needs — a database, a bucket, a topic, a queue — is **declared with a
constructor in `backend/resources.ts`**, and configured from the environment by a variable
derived from its key. Crons and functions are files, and they enter the same
graph under the name of the file.

One rule, whatever the kind: there is no second place to look, and nothing that
has to be kept in sync by hand.

## Declaring resources

Put them in `backend/resources.ts`. Exporting them is good practice — it gives
you something to import — but the declaration is what registers them.

```ts
// backend/resources.ts
import { bucket, database, queue, topic } from "@corabase/types";

/** The project's database. Reads DATABASE_URL, as it always did. */
export const main = database();

/** A second one. Reads DATABASE_URL__ANALYTICS. */
export const analytics = database("analytics", { label: "Analytics warehouse" });

/** A bucket. Reads S3_BUCKET__MEDIA. */
export const media = bucket("media", { engine: "s3", label: "Public media" });

/** A topic, delivered through the durable job queue. */
export const signups = topic<{ userId: string }>("signups");

signups.subscription("send-welcome", async (event) => {
    // …
});
```

`database()`, `bucket()` and `topic()` have been declarable since 0.17, and
`queue()` since 0.18.

Then point a table at one, by handle — the same name, spelled once:

```ts
// backend/schema/page_views.ts
import { defineTable, col } from "@corabase/server/schema";
import { analytics, media } from "../resources";

export const pageViews = defineTable("page_views", {
    database: analytics,
    columns: {
        id: col.uuid().primaryKey().defaultRandom(),
        path: col.text().notNull(),
        // A file column, stored in the `media` bucket.
        screenshot: col.storage({ path: "screenshots/", source: media, accept: ["image/*"] })
    },
    rls: "admin-only"
});
```

The compiled table records the handle's key, so past that point it is plain
data — it serialises, it compares, it reaches the admin panel through
`GET /api/schema/tables`. The string form (`database: "analytics"`) works too;
the handle is the one a rename follows and jump-to-definition lands on.

In a function, the same handles reach the resource:

```ts
import { defineFunction } from "@corabase/server/functions";
import { analytics, media } from "../resources";

export default defineFunction((app, { rebase }) => {
    app.post("/report", async (c) => {
        const rows = await rebase.sql("select count(*) from page_views", { database: analytics });
        const file = new File([JSON.stringify(rows)], "report.json", { type: "application/json" });
        await rebase.bucket(media).putObject({ key: "report.json", file });
        return c.json({ ok: true });
    });
});
```

`{ database: analytics }` runs the query on that source's own connection —
whatever `DATABASE_URL__ANALYTICS` points at, on whichever server — and no
option runs it on the default one. A key that names no configured source is
refused with an error that lists the ones there are.

### Seeing what you declared

```bash
corabase resources            # list them
corabase resources --write    # regenerate rebase.resources.json
corabase resources --check    # fail if that file is stale
```

`rebase.resources.json` is **generated** and committed. It is what a host reads
to decide what to provision *before* it runs anything — which is how a console
can say "this project wants a `media` bucket and has none" on a first deploy.
Edit the declarations, never the file; `--check` fails a build if the two
disagree.

Each entry also records **who uses it** — `table:page_views` on a
database, `column:posts.cover` on a bucket, `function:report` on whatever
the function imports from `resources.ts`. That is the map a console needs to
answer "what breaks if I remove this".

`corabase status` goes one step further: for every declaration it says whether
the environment binds it, using the same resolvers boot uses, so it cannot
reassure you about a deployment that is about to refuse to start.

### An engine the build has never heard of

Each kind owns its engine list, and an unknown one is refused at the call site
rather than accepted and failed later. Something genuinely outside the list is
spelled `custom:`:

```ts
export const objects = bucket("objects", { engine: "custom:minio" });
```

### Correcting a kind that has already shipped

For driver authors. A resource kind's registered definition is **frozen** once a
package carrying it has been published: every published driver inlines its own
copy of `@corabase/types`, and the copy compares the shared registry's entry
against its own literal and throws on any difference. Editing the literal
therefore kills every bundle built with an older driver at driver load.

`amendResourceKind` corrects what a kind *binds* — its environment bases, its
option keys — without touching the literal any older copy compares:

```ts
import { amendResourceKind } from "@corabase/types";

amendResourceKind("database", {
    envBases: ["DATABASE_URL", "DATABASE_READ_URL", "ADMIN_CONNECTION_STRING"]
});
```

The amendment applies to reads through this copy only, so an older driver keeps
binding the way it did when it was published. Use it for every correction to a
shipped kind; use `registerResourceKind` only for a kind nobody has published.

### Handing them to the frontend

The frontend does not import `backend/resources.ts`: a value import of
anything under `backend/` from `frontend/` is refused by
`pnpm check:frontend-backend-imports`, because it would ship server modules to
the browser. It does not need to. The `<Rebase>` provider reads the buckets the
backend serves from `GET /api/storage/sources` and wires each one up, and every
table the backend serves, whichever database it lives in, is reached through
the API.

What the frontend declares itself is a `direct` source — one the browser talks
to without the backend, such as Firestore — passed to `<Rebase>` as a live
instance through `dataSources` or `storageSources`. See
[Firebase](/docs/frontend/firebase/).

## Configuring each source

Environment variable names are derived from the resource key, so there is
nothing to keep in sync by hand:

```
<VARIABLE>              the default resource   DATABASE_URL, S3_BUCKET
<VARIABLE>__<KEY>       a named resource       DATABASE_URL__ANALYTICS, S3_BUCKET__MEDIA
```

The key is upper-cased and non-alphanumeric characters become underscores, so
`media-cdn` reads `S3_BUCKET__MEDIA_CDN`.

The separator is a **double** underscore on purpose. A single one would collide
with real variable names — `S3_BUCKET_NAME` would parse as the bucket for a
source called `name`.

### Databases

```bash
DATABASE_URL=postgres://localhost/app
DATABASE_URL__ANALYTICS=postgres://warehouse.internal/analytics

# Optional, per source:
DB_POOL_MAX__ANALYTICS=5
CORABASE_DRIVER__ANALYTICS=@corabase/server-postgres
```

The driver is chosen from the declared `engine` — `postgres` is the one Corabase
ships a server driver for, and the only one a table can be routed to — and
`CORABASE_DRIVER__<KEY>` overrides it for a driver of your own. A Firestore
database is not a backend resource: the CMS reads it from the browser, through
[`defineFirestoreCollection`](/docs/frontend/firebase/).
`CORABASE_DB_POOL_MAX` is a process-wide ceiling, not a per-source binding, so it
takes no suffix.

In development you set none of this: `corabase dev` serves every declared
database from its managed Postgres — a second instance for `analytics`, started
on demand — and exports `DATABASE_URL__ANALYTICS` itself. A variable you set by
hand is never overridden.

Tables and row-level-security policies are provisioned **per source**: a
table routed to `analytics` gets its table, and its policies, in the
analytics database.

On Corabase Cloud you set none of this either: see [On Corabase Cloud](#on-corabase-cloud).

### Storage

```bash
S3_BUCKET__MEDIA=my-media-bucket
S3_REGION__MEDIA=eu-central-1
S3_ACCESS_KEY_ID__MEDIA=…
S3_SECRET_ACCESS_KEY__MEDIA=…
```

The engine comes from the declaration, so there is no `STORAGE_TYPE` to set.

#### Which bucket receives an unqualified upload

A storage column that names no `source` writes to the **default**
bucket. Declaring named buckets never moves it. The default keeps its own
configuration whatever `backend/resources.ts` declares: `STORAGE_TYPE`,
`STORAGE_PATH` (`<project>/uploads` when unset), and the unsuffixed `S3_*` / `GCS_*`
variables. Adding `bucket("media", { engine: "s3" })` to a project that already
has files in `./uploads` leaves them where they are and still served. `media`
reads its own `__MEDIA` variables and, in development, stands in as its own
directory, `uploads__media`.

To send unqualified uploads to a named bucket instead, mark it:

```ts
export const media = bucket("media", { engine: "s3", default: true });
```

The default then *is* `media`. Files the default held before stay where they
are and are no longer served through it, so copy them across first:
`corabase storage move --from "(default)" --to media`.

Two sources may not share a location. If a named bucket would resolve to the
default's directory (or one inside it), or to the same object-store bucket on
the same endpoint, boot refuses and names the variable to change.

### Many buckets on one account

Every variable is read per key, which is right for the bucket name and wrong for
the credentials — fifteen buckets on one MinIO install would mean fifteen copies
of the same access key. Name an `account` and the provider-level variables are
read once:

```ts
export const media   = bucket("media",   { engine: "s3", account: "minio" });
export const avatars = bucket("avatars", { engine: "s3", account: "minio" });
```

```bash
S3_BUCKET__MEDIA=project-media       # per bucket, never shared
S3_BUCKET__AVATARS=project-avatars
S3_ACCESS_KEY_ID__MINIO=…            # read once, by both
S3_SECRET_ACCESS_KEY__MINIO=…
S3_ENDPOINT__MINIO=https://minio.internal
```

The account form covers the variables that describe the *provider*:
`S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_ENDPOINT`, `S3_REGION`,
`S3_FORCE_PATH_STYLE`, `GCS_PROJECT_ID` and `GCS_KEY_FILENAME`. The bucket name
is not one of them and never falls back — if it did, two buckets on one account
would silently become one.

A per-bucket value still wins where you set one, so a single source can be moved
to another provider without breaking the others off their shared account. There
is deliberately no fallback to the unsuffixed variable: that one belongs to the
default source, and letting a named bucket inherit it would mean a mistyped key
signs with another source's credentials.

## Topics and queues

A topic is delivered through the durable job queue: publishing writes **one row
per subscription**, so each subscriber retries on its own schedule and a broken
one neither blocks the others nor makes them run again.

```ts
await signups.publish({ userId });
```

A queue is the other shape of background work: a work list with **one
handler**, where the caller holds the job's id. Queues shipped in 0.18,
topics in 0.17.

```ts
export const thumbnails = queue<{ key: string }>("thumbnails");
thumbnails.handler(async ({ key }, { attempt }) => { /* … */ });

const { id } = await thumbnails.enqueue({ key }, { runAt: new Date(Date.now() + 60_000) });
```

Both are **at-least-once**. A worker that dies holding a job releases it and
the next one starts the handler from the top, so a handler must tolerate seeing
an event twice. Publishing or enqueueing inside a transaction that rolls back
never happened — it is a row insert.

Declaring either turns the job queue on by itself, on every boot path — a
project on the managed runtime, which has no entrypoint to pass `jobs.tasks`
through, gets its handlers this way. Publishing to a topic nothing declares, or
enqueueing on a queue with no handler, throws rather than writing rows no
worker handles.

## Crons and functions

Both are files — `backend/crons/<name>.ts`, `backend/functions/<name>.ts` —
and both enter the graph under the name of the file, which is also the id the
scheduler runs a cron as and the path a function mounts at. Neither binds from
the environment; they are in the graph so a host knows a project's schedules
before it runs anything.

```ts
export default defineCron({
    name: "Nightly cleanup",
    schedule: "0 3 * * *",
    timezone: "Europe/Madrid",
    async handler({ rebase }) { /* … */ }
});
```

Without `timezone` the schedule is read in the host's own zone — UTC in nearly
every container, yours on a laptop — so `0 3 * * *` means a different hour
either side of a deploy. An unknown zone is refused when the job loads.

## Failure behaviour

A declared server-transport data source with no connection string **fails the
boot**, naming the variable to set. This is deliberate and worth understanding:
the alternative is that tables routed to the missing source quietly fall
back to the default database. That is data landing in the wrong place behind a
server that reports itself healthy — far worse than a container that refuses to
start.

Two keys that would derive the same variable name are also rejected, because one
of them would silently read the other's configuration.

Sources declared with `transport: "direct"` are skipped entirely: the client
talks to those itself, so the backend holds no connection and demands no
configuration for them.

## Storage access control

Storage keys share one flat namespace and are not under row-level security, so
without an explicit access-control model the default would be "any signed-in user
may read, overwrite, delete or list any object". Production refuses to boot
rather than assume that.

The way to say what access means for your project is a `storageAuthorize` export
from `backend/storage.ts` — a function, because no environment variable can express
"this user may read this key":

```ts
// backend/storage.ts
import type { StorageAuthorize } from "@corabase/types";

export const storageAuthorize: StorageAuthorize = async ({ key, user, operation }) => {
    if (!user) return false;
    const [ownerId] = key.split("/");
    return ownerId === user.uid || operation === "read";
};
```

Two environment escapes exist for the cases where that really is the model:

- `STORAGE_PUBLIC_READ=true` — the bucket is a public, read-only CDN. Without a
  `storageAuthorize` hook, writes, deletes and listing are for admins only.
- `STORAGE_ALLOW_ANY_AUTHENTICATED=true` — every signed-in user is trusted with
  every file. Defensible for a single-tenant app, never for a multi-tenant one.

## Storage in production

With no bucket configured, storage is **off** in production and uploads answer
`501`. Local disk is the container filesystem, so files written there vanish on
the next restart — an upload that fails loudly can be retried, one that succeeded
into a disk about to be wiped cannot. Set `FORCE_LOCAL_STORAGE=true` only when a
durable volume really is mounted.

That volume has to hold every local bucket, not just the default one. A named
local bucket's directory sits beside the default's, `<STORAGE_PATH>__<key>`.
With `STORAGE_PATH=/storage/uploads`, `bucket("media", { engine: "local" })`
writes to `/storage/uploads__media`. Mount the volume on their parent,
`/storage`, as the compose file `corabase init` writes does, and not on
`STORAGE_PATH` itself. `STORAGE_PATH__MEDIA` sets one bucket's directory
explicitly. See [Self-hosting](/docs/deployment/self-hosting/#file-storage).

Declaring
buckets does not change the default bucket. With only `bucket("media")`
declared, the default still reads its own variables. In development it is
`./uploads`. In production, unbound, it is off like any unbound bucket: uploads
that name no `source` answer `501 STORAGE_NOT_CONFIGURED`. Boot says so
once, with both fixes: bind it (`STORAGE_TYPE=s3` and `S3_BUCKET`, or
`STORAGE_TYPE=gcs` and `GCS_BUCKET`), or mark a named bucket `default: true`.

In development, a declared bucket nothing binds is a local directory —
`uploads__media` beside the default `uploads` — whatever engine it declares, so
`bucket("media", { engine: "s3" })` plus `corabase dev` is enough to upload a
file. Boot says which engine the directory is standing in for, and `rebase
status` shows it in yellow beside the tick. That never happens in production,
or on the managed runtime: a bucket invented there would write uploads to a
container filesystem that vanishes on the next rollout, so an unbound bucket
stays unbound and answers 501.

## Related

- [Backend Overview](/docs/backend/) — where each declaration lives
- [Storage Configuration](/docs/backend/storage/) — the same shape for buckets
- [Environment & Configuration](/docs/getting-started/configuration/) — the `__SUFFIX` convention that binds a source to its variables

## On Corabase Cloud

A project's managed PostgreSQL on [Corabase Cloud](/docs/deployment/cloud/) is a
**database server**, and it holds every database the project declares. On the
next deploy after `export const analytics = database("analytics")`, the platform
creates a database named `analytics` on that server and binds it to your app as
`DATABASE_URL__ANALYTICS`, the same variable a self-hosted backend reads.

- **Billing.** Every database on the server shares its CPU, memory and disk,
  which are what the project is billed for. A second database costs nothing by
  itself; the data it holds grows the disk, and the disk is billed by size.
  Size the server for all of them under **Compute**.
- **Backups and recovery.** They are in the server's backups and move with it
  in a point-in-time recovery. `corabase cloud db backup create --database analytics`
  takes a dump of one, and restoring that dump writes back into the same database.
- **Connecting.** `corabase cloud db list` shows them, and `db info`, `db connect`
  and `db query` take `--database <key>`:

  ```bash
  corabase cloud db connect --database analytics
  ```

- **Removing.** A deploy never deletes a database. One your code stops declaring
  stays on the server until you run `corabase cloud resources prune database analytics`.

A variable you set yourself wins: with your own `DATABASE_URL__ANALYTICS` in the
project's environment the platform creates nothing for that key. A project that
brings its own database server gets no databases created on it; set a
`DATABASE_URL__<KEY>` for each one instead.

Buckets work the same way. Once the project's default bucket runs on
[Corabase Storage](/docs/deployment/rebase-storage/), every `bucket("media")` gets
a bucket and key of its own on the next deploy, bound as `S3_BUCKET__MEDIA` and
the rest of its `__MEDIA` variables. Stored bytes are measured per project,
across all of its buckets. With buckets of your own, attach each with
`corabase cloud storage attach --source <key>`.
