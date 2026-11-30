# {{PROJECT_NAME}}

A [Corabase](https://corabase.dev) project with a PostgreSQL backend.

## Quick Start

`corabase init` already generated a `.env` for you with a real `JWT_SECRET`, a
database password, and a free local database port. **Don't run
`cp .env.example .env`** — that would overwrite those generated values.
`.env.example` is a reference for the variables you can set, not a starting
point for this project.

### Prerequisites

- [Node.js](https://nodejs.org) >= 22.22
- [pnpm](https://pnpm.io) or [npm](https://www.npmjs.com) (v7+)

That is the whole list. There is no database to install: with no `DATABASE_URL`
set, `corabase dev` starts a managed PostgreSQL (PGlite) inside this project, and
the runtime creates your tables at boot.

### Run it

1. Install dependencies (skip if `init` already did this):

```bash
pnpm install   # or: npm install
```

2. Start the dev servers:

```bash
pnpm dev   # or: npm run dev
```

That is the whole first run. `corabase dev` generates the Drizzle schema and the
SDK types from `backend/schema`, starts the database, creates every table
declared there, and serves the API and the admin panel.

`corabase dev` prints the two URLs it actually bound. The first account you
register becomes the admin. `CORABASE_ADMIN_EMAIL` and `CORABASE_ADMIN_PASSWORD` in
`.env` are ignored here and read by the production boot below, where that window
is shut — see [Self-hosting](#self-hosting).

Ports are **derived from this project's path**, not fixed at 3001/5173, so
several Corabase projects can run at once without colliding. That is why the URL
in your terminal is the one to trust — and why the `PORT` and `VITE_API_URL` in
`.env` are ignored by `corabase dev` (they apply to `corabase start`, which runs the
built bundle). Pin a port with `corabase dev --port 3001` if you need a stable one.

### Variant: your own PostgreSQL

Uncomment `DATABASE_URL` in `.env` and run `pnpm dev` again. Nothing else
changes. A `DATABASE_URL` that is already set is never touched.

The migration commands work on either database. They plan changes with Atlas,
which needs a second empty database to compare against: beside your own
database Corabase makes one, and on the managed one, which serves exactly one,
the command starts a throwaway in-memory PGlite:

```bash
pnpm run db:push
```

Boot already creates missing tables and columns, and their row-level security,
additively, so `db push` is for what it deliberately leaves alone: any change
that is not purely additive — a renamed column, a narrowed type, a removed column.

The `docker-compose.yml` in this project runs PostgreSQL in a container if you
would rather not install one:

```bash
docker compose up -d db
```

## Project Structure

```
├── backend/            # The API — no admin-panel code in here
│   ├── schema/         # Your tables: defineTable(...), one per file, exported from index.ts
│   ├── functions/      # Custom API endpoints (auto-discovered)
│   ├── resources.ts    # Databases, buckets and topics this project needs
│   ├── storage.ts      # Who may read and write files in storage
│   └── src/            # Generated database schema
├── frontend/           # Your admin panel (React + Vite)
│   └── src/cms/        # customizeTable(...): how a table looks in the admin panel
├── scripts/            # Scripts that call the API, e.g. example.ts
├── corabase.json         # Which apps this repository contains
├── docker-compose.yml  # Self-hosting stack (Postgres + the Corabase runtime)
├── .env.example        # Environment variable reference
├── tsconfig.json       # Typechecks scripts/ only
└── package.json        # Root workspace config
```

Each workspace typechecks on its own, with its own `tsconfig.json`:
`cd backend && npx tsc --noEmit`, and the same in `frontend/`.
`tsc --noEmit` at the root checks `scripts/`.

There is no Dockerfile, and that is deliberate: `corabase build` produces a
**bundle** — your compiled tables, functions, crons and admin assets — and
the published `rebasepro/server` image boots it. The artifact you self-host is
the artifact Corabase Cloud runs, so moving between them changes nothing in this
repository.

If you would rather run your own server process, `corabase eject` writes the
entrypoint, a Dockerfile and a compose file that builds them.

### Custom Functions

Drop a Hono app in `backend/functions/` and it's auto-mounted at `/api/functions/<name>`:

```typescript
// backend/functions/hello.ts
import { defineFunction, requireAuth, requireAdmin } from "@corabase/server/functions";

export default defineFunction((app) => {
    // Deliberately public — anyone can call this.
    app.get("/", (c) => c.json({ status: "ok" }));

    // 401 without a valid token.
    app.post("/", requireAuth, async (c) => {
        const body = await c.req.json();
        return c.json({ message: `Hello, ${body.name}!` });
    });

    // 401 anonymous, 403 without the `admin` role. Order matters.
    app.get("/stats", requireAuth, requireAdmin, (c) => c.json({ ok: true }));
});
```

Call from the client SDK: `client.functions.invoke("hello", { name: "World" })`.
It sends POST by default — for the GET route above, pass
`{ method: "GET" }` as the third argument.

**Functions are not authenticated for you.** The functions router parses the
caller's token into the request context but does not reject anonymous requests —
webhook receivers have no token to send. So every route here is public until a
guard says otherwise, and reading `c.get("user")` is not a guard: an anonymous
caller simply gets `undefined` and the handler runs. Put `requireAuth` /
`requireAdmin` in the route's own middleware slot rather than in `app.use()`,
which only covers routes declared below it.

### Tables and the admin panel

A table is declared once, in `backend/schema/<table>.ts`, with its columns,
relations and row-level security:

```typescript
// backend/schema/tags.ts
import { defineTable, col } from "@corabase/server/schema";

export const tags = defineTable("tags", {
    columns: {
        id: col.integer().primaryKey().generatedByDefaultAsIdentity(),
        name: col.text().notNull()
    },
    rls: "inherit" // the defaultRls exported from backend/schema/index.ts
});
```

The admin panel lists every table the backend serves, with no code. To change
how one looks — labels, icons, enum colours, a custom field — add
`frontend/src/cms/<table>.tsx`, which imports the table as a type only, so no
server code reaches the browser:

```tsx
// frontend/src/cms/tags.tsx
import { customizeTable } from "@corabase/cms";
import type { tags } from "../../../backend/schema/tags";

export const tagsCms = customizeTable<typeof tags>("tags", {
    icon: "Tag",
    fields: { name: { name: "Tag Name" } }
});
```

and list it in `frontend/src/App.tsx`: `<RebaseCMS tableCustomizations={[tagsCms]} />`.

## Environment Configuration

All configuration is managed through a single `.env` file in the project root. Both the backend and frontend read from this file:

- **Backend**: the runtime loads the project root's `.env` before it boots
- **Frontend**: Vite reads `VITE_*` variables via `envDir` pointing to the project root
- **Scripts**: load via `dotenv` from the project root

`init` already generated your `.env`. See the comments in `.env.example` for details on each variable, and edit `.env` directly to change any of them.

## Self-hosting

Two containers: PostgreSQL, and the Corabase runtime with your built project
mounted into it. There is no application image to build.

```bash
# 1. Build your project into ./dist-bundle
pnpm run build          # or: npm run build

# 2. Start PostgreSQL and the runtime. Boot creates the tables from
#    backend/schema, so a first deploy needs nothing else.
docker compose up -d

# View logs
docker compose logs -f api

# Stop
docker compose down

# Stop and remove data
docker compose down -v
```

For a later change that boot leaves alone (a renamed column, a narrowed
type, a removed field), push it to the compose database with
`pnpm corabase db push --docker` (or `npx corabase db push --docker`): `--docker`
points the command at that database, so `.env` needs no edit.

One container now serves the API at `/api` and the admin at `/` — same origin,
so there is no CORS between them and no second web server to run.

Sign in as `CORABASE_ADMIN_EMAIL` with `CORABASE_ADMIN_PASSWORD`, both in `.env`.
This stack runs with `NODE_ENV=production`, where the first-account-becomes-admin
window is shut — it has to be, because the container answers on a hostname
before you have typed anything, so whoever reached the sign-up form first would
own the deployment. The runtime creates that one account while the user table is
empty and never again. Change the email to yours before the first boot, and
change the password after signing in.

To upgrade Corabase, set `CORABASE_VERSION` in `.env` and restart. Your bundle is
untouched.

> `docker compose` reads the generated `.env` as-is. Set production values
> (a strong `DATABASE_PASSWORD`, `JWT_SECRET`, storage credentials, …) by
> editing `.env` directly — see `.env.example` for the full list. Do not
> `cp .env.example .env`; that discards the values `init` generated.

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

## Documentation

- [Corabase Docs](https://corabase.dev/docs)
- [GitHub](https://github.com/rebasepro/rebase)
