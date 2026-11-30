# {{PROJECT_NAME}}

A headless Corabase backend: a REST API, auth, storage, realtime and backups over
your PostgreSQL database.

There is no `backend/schema/` directory. The server reads your database schema
at boot and serves your tables, so the API follows your migrations — change the
schema, restart the backend, and the endpoints change with it.

## Serving a table

A table is served once it has an authorization model: row-level security
enabled. Until then the server skips it — deliberately, so a new table is never
exposed just by existing — and logs each table it skipped and why. A table with
row-level security on but no policy yet is served and returns no rows (the boot
log names it); a policy is what opens it:

```sql
ALTER TABLE your_table ENABLE ROW LEVEL SECURITY;
-- rebase.uid() is text: the cast makes this work for a uuid or integer column too.
CREATE POLICY your_table_owner ON your_table
    FOR ALL USING (user_id::text = rebase.uid());
```

`rebase.uid()`, `rebase.roles()` and `rebase.jwt()` are provided by Corabase and read the
identity of the authenticated request.

Serving one anyway is `baas: { unprotectedTables: "serve" }`, and it is passed
to `initializeRebaseBackend` — so it needs a project that owns its entrypoint.
This scaffold has none: the published runtime boots it. Run `corabase eject` if
you want that file, and read the flag for what it is — every authenticated
request runs as one database role, so a table with no policy is handed whole to
every signed-in caller.

## Run it

```bash
pnpm install
pnpm dev
```

`corabase dev` prints the URL it bound, and a box with the API, the Swagger path
and the database it is using. **Read that box**: the port is derived from this
project's path rather than fixed, so several Corabase projects can run at once,
and `PORT` in `.env` applies to `corabase start`, not here.

- API: `<the printed URL>/api/data/<table>` — once a table is served
- Docs: `<the printed URL>/api/docs` — likewise; the OpenAPI document of the tables you may see, for a signed-in caller. Set `CORABASE_ENABLE_SWAGGER=true` to publish it to everyone with the Swagger UI at `/api/swagger`
- Health: `<the printed URL>/health`

A headless project starts with no tables, so the first two answer
`404 NO_TABLES` until you create one and restart — the box `corabase dev`
prints says the same thing. See [Serving a table](#serving-a-table).

There is no database to install: with no `DATABASE_URL` set, `corabase dev` runs a
managed PostgreSQL for this project, with its data under `.rebase/`. Set
`DATABASE_URL` in `.env` to point at a database of your own — it always wins.
`corabase db url` prints whichever one is in use, so it pipes straight into psql.

## Use it from an app

```ts
import { createRebaseClient } from "@corabase/client";

// The URL `corabase dev` printed. `pnpm example` reads it from .rebase-dev-url
// for you rather than hardcoding a port.
const rebase = createRebaseClient({ baseUrl: process.env.CORABASE_URL! });
const posts = await rebase.data.table("posts").find();
```

## Corabase Cloud

`corabase cloud deploy` deploys this project to the Corabase Cloud project this
directory is linked to. For that project's database, with nothing installed
but the CLI (an organization owner or admin only):

```bash
corabase cloud db query "select count(*) from posts"   # one statement, its result printed
corabase cloud db query --file backend/sql/extras.sql  # a file of functions, triggers or DO blocks, as one script
corabase cloud db connect                              # a local port for psql or a GUI, while it runs
```

### File storage

A new Cloud project has no bucket, so uploads are refused with
`501 STORAGE_NOT_CONFIGURED` until you give it one. Nothing is written to the
container's disk, which every deploy replaces. Pick one, then deploy again:

```bash
corabase cloud storage create            # a bucket Corabase runs for you (the console's Storage page does the same)
corabase cloud storage attach --bucket <name> --access-key-id <id> --secret-access-key <secret> [--endpoint <url>]
                                       # your own S3-compatible bucket: AWS, R2, B2, MinIO…
corabase cloud deploy                    # the tenant picks the bucket up on its next deploy
```

`corabase cloud storage` lists what the project has.

### Cloning this project

The link to the cloud project is `.rebase/cloud.json`, and `.rebase/` is not
committed: it also holds this machine's development database. A fresh clone is
not linked, so every `corabase cloud` command answers "this directory is not
linked" until you run, once:

```bash
corabase cloud login
corabase cloud link --project <slug>   # `corabase cloud projects list` names the slugs
```

## Declaring your tables in code

The one-line switch: create `backend/schema/index.ts`. Once it exists, the
tables it exports are the schema — `pnpm dev` creates and migrates them, and the
server serves those rather than reading the database. `pnpm schema:introspect`
writes that directory from the tables you already have, one
`defineTable(...)` per table, each with its row-level security written out:

```ts
// backend/schema/posts.ts
import { defineTable, col } from "@corabase/server/schema";

export const posts = defineTable("posts", {
    columns: {
        id: col.uuid().primaryKey().defaultRandom(),
        title: col.text().notNull(),
        authorId: col.text().notNull()
    },
    rls: [{ operations: ["select", "update", "delete"], ownerField: "authorId" }]
});
```

```ts
// backend/schema/index.ts
export { posts } from "./posts";
```

## Adding an admin UI later

Nothing here locks you out of it. `pnpm corabase apps add admin` (add
`--path /admin` to serve it there) writes the `frontend/` that `corabase init`
without `--headless` would have, with its workspace and its app in
`corabase.json`; then `pnpm install` and `pnpm run dev`. `<RebaseCMS />` lists
every table the backend serves with no code, and `frontend/src/cms/<table>.tsx`
customizes one with `customizeTable(...)`. There is no `backend/src/index.ts` to edit — the
published runtime boots this project — and `corabase eject` writes one if you want
to own the entrypoint.
