---
title: Splitting into several processes
sidebar_label: Split Processes
description: Run one bundle as several cooperating processes — an API, a functions tier, a worker — from the same published runtime image, so a heavy custom function stops competing with the data API.
---

## Overview

A Corabase deployment is normally one process serving everything: the data API,
auth, storage, your custom functions, cron and the job queue. That is the right
shape for almost every deployment and it stays the default.

When it stops being the right shape — a custom function that pins the event loop,
a function tier that should scale or restart independently of the API — you can
boot **the same image and the same bundle** several times over and have each
process serve a different part of the project. There is nothing new to build and
nothing for a client to know about: the URLs do not change.

One environment variable decides what a process is:

```bash
CORABASE_ROLE=api        # data, auth, admin, storage, meta — everything but functions
CORABASE_ROLE=functions  # custom functions only
CORABASE_ROLE=worker     # no HTTP surface: cron and the job queue
CORABASE_ROLE=all        # the default: everything, one process
```

## What each role serves

| | `all` | `api` | `functions` | `worker` |
| --- | :---: | :---: | :---: | :---: |
| `/api/auth`, `/api/data`, `/api/storage`, `/api/meta` | ✅ | ✅ | — | — |
| `/api/admin` (logs and the schema editor among it) | ✅ | ✅ | — | — |
| `/api/functions/*` | ✅ | forwards (see below) | ✅ | — |
| `/api/admin/cron` (the admin surface) | ✅ | ✅ | — | — |
| `/health`, `/livez`, `/metrics` | ✅ | ✅ | ✅ | ✅ |
| Serves websockets, consumes change events | ✅ | ✅ | — | — |
| Creates the schema at boot | ✅ | ✅ | — | — |
| Runs the cron scheduler | ✅ | ✅ | — | ✅ |
| Runs job-queue workers | ✅ | ✅ | — | ✅ |

Health and metrics are on every role without exception; `/metrics` answers only with `CORABASE_METRICS=true`. A process an
orchestrator cannot probe is a process it cannot roll.

`GET /api/auth/config`,
what the sign-in screen reads, follows the rest of `/api/auth`: only `api` and
`all` serve it.

Realtime is on the list because it costs something whether or not anyone uses
it: a process that consumes change events holds a `LISTEN` connection outside
the pool for as long as it runs, and installs the capture triggers at boot. Only
a process serving websockets has anyone to deliver to, so the two roles that
serve none do neither. **Writes made by those processes are still heard.** With
change capture on, the capture is database triggers, so a change is published by
the database rather than by whichever process made it. With capture off
(`REALTIME_CDC=off`, or `auto` falling back because the database role cannot
create triggers), a `worker` or `functions` process announces each of its own
writes on the cross-instance channel instead, without holding a `LISTEN`
connection. Either way, a function that writes a row still wakes up every
subscriber on the `api`.

Give every process the same `REALTIME_CDC`. A process that owns the schema
with `REALTIME_CDC=off` removes the capture triggers at boot, and an `api`
still set to `auto` would then listen for changes nobody announces.

## Docker Compose

Two services from one image, one bundle and one database:

```yaml
services:
  api:
    image: rebasepro/server:latest
    environment:
      CORABASE_ROLE: api
      CORABASE_FUNCTIONS_UPSTREAM: http://functions:8080
      DATABASE_URL: postgres://rebase:${POSTGRES_PASSWORD}@db:5432/rebase
      JWT_SECRET: ${JWT_SECRET}
      CORABASE_SERVICE_KEY: ${CORABASE_SERVICE_KEY}
      CORS_ORIGINS: ${CORS_ORIGINS}
    volumes:
      - ./dist-bundle:/bundle
    ports:
      - "8080:8080"

  functions:
    image: rebasepro/server:latest
    environment:
      CORABASE_ROLE: functions
      CORABASE_MIGRATE_ON_BOOT: none
      TRUSTED_PROXY_HOPS: 1
      DATABASE_URL: postgres://rebase:${POSTGRES_PASSWORD}@db:5432/rebase
      JWT_SECRET: ${JWT_SECRET}
      CORABASE_SERVICE_KEY: ${CORABASE_SERVICE_KEY}
      CORS_ORIGINS: ${CORS_ORIGINS}
    volumes:
      - ./dist-bundle:/bundle
```

```bash
docker compose up --scale functions=3
```

Both processes need the same `DATABASE_URL`, the same `JWT_SECRET` and the same
`CORABASE_SERVICE_KEY` — they are one deployment, and a token minted by one has to
be accepted by the other. A process with `CORABASE_FUNCTIONS_UPSTREAM` and no
`CORABASE_SERVICE_KEY` refuses to boot: its own `corabase.functions.invoke(...)`
calls, from a hook or a cron job, reach the functions process with that key.

## Keeping the URLs the same

`CORABASE_FUNCTIONS_UPSTREAM` tells the `api` process to forward `/api/functions/*`
to the functions process rather than serve it. It must be an `http://` or
`https://` URL; anything else stops the boot. Only `api` and `worker` read it
(see [Cron and background jobs](#cron-and-background-jobs) for the worker). Clients, generated SDKs and API
keys see exactly the surface they saw before the split, so no application code
changes and you do not have to stand up a reverse proxy to try one.

A production deployment may prefer to route the path at its ingress instead, in
which case leave `CORABASE_FUNCTIONS_UPSTREAM` unset — the `api` process then
answers 404 for those paths and the proxy in front decides where they go.

### Proxy hops

When the API forwards, it appends the caller's address to `X-Forwarded-For`. That
makes the functions process sit behind **one more proxy hop** than the API does,
and it must be told so:

```bash
# api behind one ingress            → TRUSTED_PROXY_HOPS=1
# functions behind that ingress AND the api → TRUSTED_PROXY_HOPS=2
```

`TRUSTED_PROXY_HOPS` is the number of reverse proxies you actually run in front
of a process. Each one appends the address it saw to `X-Forwarded-For`, so the
real client is the Nth entry from the right; everything further left is
client-supplied and ignored, which is what stops a caller spoofing the header to
rotate rate-limit keys. It defaults to `0` — no proxy trusted.

Get this wrong and nothing breaks visibly: rate limiters on the functions process
key every request to the API container's address, so all your callers share one
bucket, and the IP recorded on every auth event is the same one.

## One process owns the schema

Exactly one process in a split deployment creates tables and applies RLS
policies at boot, and that is the `api` (or `all`) one. Every other process must
set:

```bash
CORABASE_MIGRATE_ON_BOOT=none
```

This is **required**, not advisory: a `functions` or `worker` process left on the
default refuses to start, and says so. `CREATE … IF NOT EXISTS` reads the catalog
and then writes to it as two separate steps, so processes booting together do
collide — and a deployment where several of them race to provision the same
schema is not one anybody designed.

In a
[custom server](/docs/backend/custom-server/), the same decision is the
`provision` option of `createCorabaseBackend`: `true` in the process that owns the
schema, and `{ tables: false, realtime: false }` in every other one, which
still keeps the framework's own tables. `CORABASE_MIGRATE_ON_BOOT=none` turns the
table schema off there as well. Background work is decided the same way:
a process that never calls `start()` runs no cron scheduler and no job workers,
and one that does runs those its `ownership` option gives it.

## Serving one function per process

A process can serve a named subset, which is how one expensive function gets its
own replica count without its code moving anywhere:

```bash
CORABASE_FUNCTIONS_ONLY=send-invoice
CORABASE_FUNCTIONS_EXCLUDE=debug-tools
```

Names are filenames without the extension — the same name the function is mounted
under. A name the bundle does not contain **fails the boot**, and the error lists
the names it does contain. A process configured for one function exists for that
function, so a typo that silently served nothing would be the worst outcome
available.

## Cron and background jobs

Both are already safe to run in more than one process: the cron scheduler claims
each `(job, slot)` pair in the database, and the job queue claims rows with
`FOR UPDATE SKIP LOCKED`. So `api` keeps running both by default and a two-service
split is complete without a third container.

Add a `worker` process when you want scheduled work off the request path, and
turn it off on the API:

```yaml
  api:
    environment:
      CORABASE_CRON_SCHEDULER: "false"
      CORABASE_JOB_WORKERS: "false"

  worker:
    environment:
      CORABASE_ROLE: worker
      CORABASE_MIGRATE_ON_BOOT: none
      CORABASE_SERVICE_KEY: ${CORABASE_SERVICE_KEY}
      # Only if a job calls corabase.functions:
      CORABASE_FUNCTIONS_UPSTREAM: http://functions:8080
```

A job that moves to a worker keeps `corabase.dataAsAdmin`, `corabase.sql`,
`corabase.storage` and `corabase.email`, which talk to the database, the buckets and
the mail server directly. It also keeps:

- **`corabase.admin`** (users, roles, password resets) **and `corabase.cron`.** A
  worker serves no admin surface on its port, but carries these two in-process,
  for its own jobs only.
- **`corabase.functions`, with `CORABASE_FUNCTIONS_UPSTREAM`.** A worker serves no
  functions. With the upstream set, its own `corabase.functions.invoke(...)`
  calls are forwarded to the functions process, where the function sees the
  call as the service. The worker still answers nothing under `/api/functions`
  on its port. The worker needs the deployment's `CORABASE_SERVICE_KEY` for this,
  like the `api`.

It loses `corabase.auth`: those are a person's sign-in flows, and a worker
serves none. For account work from a job, use `corabase.admin`. It also loses the
rest of the admin API (backups, logs, the schema editor and so on), and
`corabase.functions` when no upstream is set. A call to any of these answers
`404 NOT_FOUND` naming the surface that is off and what to do instead.

A `functions` process never runs either. It is scaled by request load and
replaced at will, and giving it scheduled work would make its replica count mean
something it should not.

Note that enqueueing — `jobQueue.enqueue`, a declared queue's `enqueue`, a
topic's `publish` — keeps working everywhere, including on a process that runs
no workers — enqueueing is a write, running is a poll loop, and only
the second is what a role turns off.

## What splitting does not give you

**Shared rate limits, unless you ask.** The default store is per process, so N
processes multiply every caller's allowance by N with nothing in any log to say
so. Set `CORABASE_RATE_LIMIT_STORE=sql` on every process that serves HTTP — it
counts in Postgres, so the limit is the limit however many replicas there are.
(The Helm chart sets it for you and refuses to render a multi-process topology
that leaves it on `memory`.)

**Cross-instance channels.** Broadcast and presence use an in-memory bus by
default, which does not cross processes. This is a *replica count* question
rather than a split question — it is equally true of a single-role deployment
scaled to three — so set `REALTIME_CHANNEL_BUS=postgres` (or `realtime.bus` in
config) whenever more than one process serves websockets.

**Scale to zero.** Nothing here scales a process down to nothing or spins one up
on demand. That is a platform capability, not a runtime one.

Everything else a process keeps to itself is on one list:
[Running more than one instance](/docs/deployment/multiple-instances/).

## Releasing one unit on its own

Everything above splits *where the work runs*. All of it still ships as one
build: one image, one bundle, rolled together. That is the right default, and
most deployments should stay there.

A unit can also be held at a build of its own — a function fix that does not
restart the API:

```yaml
# values.yaml
split: true
functions:
  enabled: true
  image:
    tag: "0.41.0"     # this unit only; the rest stay on the release-wide tag
```

Only the tag is usually worth pinning: the repository is inherited, so this is
one project and one image with one unit moved. `bundleUrl` does the same job
when `bundle.mode: url`.

### The rule

Two units on different builds are two sets of tables against **one**
database, and only one unit provisions it. So:

> **The unit that owns the schema rolls first. A unit may lag; it must never
> lead.**

That is the migration Job, or the `api` when the Job is off. A unit running
*ahead* of the schema queries columns that do not exist yet and relies on RLS
policies nobody applied — the first is a SQL error on one route, the second is an
empty result with a 200. A unit running *behind* is the ordinary state of any
rollout in progress.

### What checks it

The process that provisions records the schema version it applied, in the
database. Every other process computes its own from the tables it loaded and
compares. On a disagreement it says so, naming both:

```
⚠️ [schema] The database was last provisioned from a different set of tables
   than this process was built from (database v2:6f2a…, this process v2:91cd…).
```

It warns and serves, because during a rollout that disagreement is *correct* —
the units that have not rolled yet are supposed to be behind. Set
`CORABASE_REQUIRE_SCHEMA_MATCH=true` (or `sharedState.requireSchemaMatch` in the
chart) to refuse the boot instead, on a deployment that would rather not serve
at all than serve wrong.

Both sides of that comparison are **computed**, never read from a manifest. A
version a build declares about itself is not evidence that the database agrees
with it.

Nothing checks the *direction* — a schema version is a hash, so it can say the
two disagree and never which is ahead. That is what makes the rollout order a
rule you follow rather than one the runtime can enforce.

## Upgrading

Unchanged: every process runs the same published image, so an upgrade is the same
tag change on each of them. Roll the process that owns the schema — the `api`,
or the migration Job — first, so the new version's schema is in place before
the other processes run against it: a unit may lag, never lead (see
[The rule](#the-rule)).

## Related

- [Deployment Guide](/docs/getting-started/deployment/) — the single-process deployment this splits
- [Environment & Configuration](/docs/getting-started/configuration/) — `CORABASE_ROLE`, `CORABASE_CRON_SCHEDULER` and `CORABASE_MIGRATE_ON_BOOT`
- [Kubernetes](/docs/deployment/kubernetes/) — one deployment per role
