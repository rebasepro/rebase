---
title: Deployment
sidebar_label: Deployment
description: Deploy your Corabase project to production using Docker, cloud platforms, or manual setups.
---

## What a Deployment Serves

A Corabase project deploys as **one server** (on Corabase Cloud: `https://<project>.rebase.website`). That server handles:

- **`/api/*`** — the data API, authentication, realtime, and storage
- **everything else** — your built `frontend/` as a static SPA

There is no separate admin service: the admin panel is part of a frontend, so where it appears depends on what your frontend is, and on whether you give it a hostname of its own.

| Project type | Root URL shows | Admin panel is at |
|--------------|----------------|-------------------|
| Default scaffold (`corabase init`) | The admin panel | `/` — the frontend **is** the admin |
| Custom product frontend | Your app | Wherever you mount it, commonly `/admin` — see [Changing the Base URL](#changing-the-base-url) |
| Admin as an app on its own hostname | Your app | `https://admin.example.com/`, served by the same server — see [Changing the Base URL](#changing-the-base-url) |
| Backend-only project | Nothing (API only) | Not deployed |

:::note[First visit]
A fresh **production** deployment does not offer a bootstrap screen, and its first registration is an ordinary account. Name the administrator before the first boot instead — see [Your first admin](#your-first-admin).
:::

## Docker Compose (Recommended)

The generated project already includes a working `docker-compose.yml` — **that
file is the one to use for a scaffolded project**, as-is rather than
hand-written or copied from elsewhere. `corabase init` filled in its secrets, its
first admin account and its pinned runtime version, and it is booted by the
framework's own acceptance gate on every push. It runs **two** containers,
Postgres and the published Corabase runtime with your built bundle mounted into
it. There is no application image to build.

[Self-Hosting](/docs/deployment/self-hosting) covers the same deployment without
a scaffold behind it, using
[`infra/docker/docker-compose.selfhost.yml`](https://github.com/rebasepro/rebase/blob/main/infra/docker/docker-compose.selfhost.yml)
from the Corabase repository — and the two things this file deliberately leaves
out: a connection pooler, and running functions and the job worker as their own
processes.

```bash
corabase build          # produces ./dist-bundle
docker compose up -d
```

`corabase build` first, always: the `api` service mounts `./dist-bundle`, and
without it the container starts against an empty directory.

The shape of the generated file:

```yaml title="docker-compose.yml (generated — abridged)"
services:
  db:
    image: pgvector/pgvector:pg18
    environment:
      POSTGRES_USER: rebase_app
      POSTGRES_PASSWORD: ${DATABASE_PASSWORD:-changeme}
      POSTGRES_DB: rebase
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U rebase_app -d rebase"]

  api:
    # The published runtime. Upgrading Corabase is a tag change, not a rebuild.
    image: rebasepro/server:${CORABASE_VERSION:-latest}
    depends_on:
      db:
        condition: service_healthy
    ports:
      - "${PORT:-3001}:3001"
    environment:
      NODE_ENV: production
      DATABASE_URL: postgresql://rebase_app:${DATABASE_PASSWORD:-changeme}@db:5432/rebase
      JWT_SECRET: ${JWT_SECRET:?set JWT_SECRET in .env}
      CORABASE_SERVICE_KEY: ${CORABASE_SERVICE_KEY:?set CORABASE_SERVICE_KEY in .env}
      CORS_ORIGINS: ${CORS_ORIGINS:?set CORS_ORIGINS in .env}
      # This service runs in production, where the first account to register is
      # not promoted to admin. So the admin is named instead.
      CORABASE_ADMIN_EMAIL: ${CORABASE_ADMIN_EMAIL:?set CORABASE_ADMIN_EMAIL in .env}
      CORABASE_ADMIN_PASSWORD: ${CORABASE_ADMIN_PASSWORD:?set CORABASE_ADMIN_PASSWORD in .env}
      DISABLE_SELF_REGISTRATION: ${DISABLE_SELF_REGISTRATION:-true}
    volumes:
      # Your built project, from `corabase build`. Read-only: the build vendors
      # the bundle's dependencies by default, so nothing has to write here.
      - ./dist-bundle:/bundle:ro

volumes:
  postgres_data:
```

See [Your first admin](#your-first-admin) below for the three `CORABASE_ADMIN_*` / `DISABLE_SELF_REGISTRATION` lines.

The bundle is mounted read-only. `corabase build` installs the project's declared
dependencies into `dist-bundle` unless you pass `--no-vendor`, in which case the
runtime installs them at every start and the mount has to be writable — drop the
`:ro`. See [Self-hosting](/docs/deployment/self-hosting/#dependencies).

`corabase init` writes all of these into `.env` for you, including a generated
admin password. Each is declared with `${VAR:?…}`, so a missing one stops the
stack with a message naming it rather than starting something half-configured —
and Compose interpolates the whole file before selecting services, so a missing
one stops `docker compose up -d db` too.

Change the admin email to yours, sign in, and change the password. See [Your
first admin](#your-first-admin).

### The schema

The runtime creates missing tables at boot, **including the ones `backend/schema` declares** —
`CORABASE_MIGRATE_ON_BOOT` defaults to `ensure`, which is additive across the whole
schema and applies row-level security with it. A first `docker compose up`
against an empty database comes up serving your tables.

What boot never does is change something that already exists: it does not alter
a column type, drop anything, or edit an existing enum's labels, because a
container restart must not reshape a schema as a side effect of a deploy. Those
go through the CLI, from a checkout or a CI job pointed at the production
database:

```bash
pnpm run db:push
```

Run it for any change that is not purely additive — a renamed column, a
narrowed type, a removed field.

For a **versioned, team workflow**, commit migration files with
`pnpm run db:generate` and run `pnpm run db:migrate` as a release step instead.
Either way it runs from a project checkout, not inside the running container —
the runtime image ships without the CLI.

## Your first admin

**Set `CORABASE_ADMIN_EMAIL` and `CORABASE_ADMIN_PASSWORD` before the first boot.**
Every platform guide on this site points here, because this is the one step that
has no recovery from the outside.

On Corabase Cloud there is nothing to set: the owners and admins of the
organization that owns the project open its admin panel from the project's page
in the console (**Open CMS**, or **Continue with Corabase Cloud** on the admin's
own login screen) and are signed in as admins. This section is for every other
place you run Corabase.

A fresh database has no users, and outside production the registration policy
admits the first sign-up and promotes it to admin. It has to: bootstrapping an
admin needs a caller who is already signed in, so an empty database with no such
rule is a dead end. On a laptop the person at the keyboard is the operator and
that is exactly right.

It is exactly wrong on a host with a public name. The shipped artifacts bring
DNS and TLS up before the operator has typed anything, so the window is open to
the internet from the first second — and whoever reaches the sign-up form first
owns the deployment.

So under `NODE_ENV=production` that window is closed. An empty user table
refuses the bootstrap registration with `SETUP_REQUIRED`, an account created
through open registration is an ordinary account, `GET /api/auth/config` never
advertises `needsSetup`, and `POST /api/admin/bootstrap` refuses.

`corabase dev` reads the same `.env` and deliberately ignores both variables, and
says so at boot: locally the first registration is still the way in. The values
`corabase init` wrote belong to the production boot. Seeding on both sides would
spend the window before the developer had opened the app, which is what made the
quickstart's own first step produce a role-less account.

That leaves two ways in, neither of which is a race:

```bash
CORABASE_ADMIN_EMAIL=you@example.com
CORABASE_ADMIN_PASSWORD=<at least 12 characters>
DISABLE_SELF_REGISTRATION=true
```

The runtime creates that account once, while the user table is empty, and does
nothing on every boot after that. Or assign the role to an existing user with
the service key, if you provision accounts out of band.

Two rules the runtime enforces at boot, both of which produce an account nobody
can use if you get them wrong:

- The password must be **at least 12 characters**, or it is refused and no
  account is created.
- The address must be one `POST /api/auth/login` accepts — it parses its body
  with `z.string().email()`, so a domain with no dot (`admin@localhost`) seeds
  fine and then answers 400 on every sign-in. Boot refuses that address too.

Set both or neither: half a credential is a typo, and the deployment it produces
— self-registration off, no admin — needs a `psql` prompt to recover. Boot warns
when the table is empty in production and no admin is named.

Sign in and change the password. It is sitting in plain text wherever you put
your environment.

## Production Checklist

Before deploying to production, ensure:

| Item | Details |
|------|---------|
| **First admin** | Set `CORABASE_ADMIN_EMAIL` and `CORABASE_ADMIN_PASSWORD` **before the first boot**, and `DISABLE_SELF_REGISTRATION=true`. In production the first account to register is not promoted — see [Your first admin](#your-first-admin). |
| **NODE_ENV** | `NODE_ENV=production`. It is what closes the bootstrap window, refuses local file storage, requires `CORS_ORIGINS`, and turns the OpenAPI docs off. A deployment left at the default is running in development mode. |
| **Database schema** | Boot creates your declared tables and their RLS additively. Run `pnpm run db:push` (or `pnpm run db:migrate`) for anything not purely additive. |
| **JWT_SECRET** | Use a cryptographically strong random string (≥ 32 chars). Never reuse across environments. |
| **DATABASE_URL** | Use a managed Postgres instance (Neon, Supabase, RDS) with TLS enabled |
| **CORS_ORIGINS** | Always, not only when the frontend is on another domain. The runtime refuses to start in production with neither `CORS_ORIGINS` nor `FRONTEND_URL`, because an API that guesses its allowed origins eventually allows the wrong one. |
| **Storage access control** | A configured bucket **refuses to boot in production** without an access-control model. Storage is not under row-level security and its keys share one flat namespace, so an allow-all default lets any signed-in user list (`GET /storage/list?prefix=`) and then read, overwrite or delete every other user's files. Satisfy it with a `storageAuthorize` hook or `storagePolicies` (the scaffold ships a hook in `backend/storage.ts`), or state the intent with `STORAGE_PUBLIC_READ` for a genuine public CDN, or `STORAGE_ALLOW_ANY_AUTHENTICATED` for a single-tenant app where every account is trusted with every file. |
| **Storage backend** | `STORAGE_TYPE=local` in production is **dropped**, and uploads answer `501 STORAGE_NOT_CONFIGURED` — the container filesystem is destroyed on the next restart, so a local backend is silent data loss. Use `s3` or `gcs`, or set `FORCE_LOCAL_STORAGE=true` if the path really is a durable volume. |
| **MFA_ENCRYPTION_KEY** | Set it (32+ random characters) if you use TOTP. Unset, stored secrets are encrypted with `JWT_SECRET` — so rotating that signs everybody out *and* makes every enrolled authenticator undecryptable. |
| **HTTPS** | Terminate TLS at your reverse proxy (nginx, Cloudflare, load balancer) |
| **Public reads still need a caller** | `access: "public"` widens which *rows* a caller sees, not who may call: an anonymous request to `/api/data/*` answers 401 while `AUTH_REQUIRE` is on. Set `AUTH_REQUIRE=false` for a public site that reads its own backend, and let RLS alone decide. It is an environment variable, so a local `.env` that sets it does **not** travel with your deploy. |

## Native Modules on the Managed Runtime

Corabase Cloud's managed runtime runs your bundle inside a shared image. It has no
compiler and no way to load a **native module** — anything shipping a prebuilt
`.node` binary. The most common one by far is `sharp`, which is also the obvious
dependency for anything serving images.

`corabase cloud deploy` refuses this before the upload rather than after:

```
This bundle depends on native modules (sharp), which the managed runtime cannot run
```

Three ways through, in the order they are usually right:

1. **Move the work to build time.** Resize and re-encode images in your build
   step and deploy the results. Nothing native runs in the request path.
2. **Use a service.** An image CDN or a transform API does the same work behind
   a URL.
3. **Run your own container.** A self-hosted deployment (Docker, Kubernetes, any
   of the [platform guides](/docs/deployment/self-hosting)) is your image, so it
   can carry whatever it likes.

Functions that merely need Node rather than a native binary are fine — the
deploy reports those separately (`1 of 3 function(s) depend on Node`) and runs
them. [Managed backend runtime](/docs/deployment/managed-runtime/) covers the
rest of what the managed runtime allows: binaries, memory, timeouts, the
filesystem, secrets, storage and outbound network.

## Serving the Frontend

In production, the backend can serve the frontend as a static SPA:

```typescript
import { serveSPA } from "@corabase/server";
import path from "path";

// After initializeRebaseBackend()
serveSPA(app, { frontendPath: path.resolve(process.cwd(), "../frontend/dist") });
```

Build the frontend first:

```bash
cd frontend && pnpm build
```

This way you only need to deploy one server that handles both SPA and API.

## Platform Deployment Guides

Detailed step-by-step guides for each platform:

| Platform | Type | Guide |
|----------|------|-------|
| **AWS** | App Runner / ECS + RDS | [Deploy on AWS →](/docs/deployment/aws) |
| **Google Cloud** | Cloud Run + Cloud SQL | [Deploy on GCP →](/docs/deployment/gcp) |
| **Azure** | Container Apps + PostgreSQL | [Deploy on Azure →](/docs/deployment/azure) |
| **Hetzner Cloud** | VPS + Docker Compose | [Deploy on Hetzner →](/docs/deployment/hetzner) |
| **Scaleway** | Serverless Containers | [Deploy on Scaleway →](/docs/deployment/scaleway) |
| **Railway** | PaaS (auto-detect Dockerfile) | [Deploy on Railway →](/docs/deployment/railway) |
| **Fly.io** | Container runtime | [Deploy on Fly.io →](/docs/deployment/flyio) |
| **InstaPods** | Node + PostgreSQL in one pod, no Docker | [Deploy on InstaPods →](/docs/deployment/instapods) |
| **Hostman** | App Platform + Managed PostgreSQL, or a VPS | [Deploy on Hostman →](/docs/deployment/hostman) |

:::caution
Cloud Run and other serverless platforms are stateless. Use **S3 storage** instead of local filesystem for file uploads, and set `--min-instances 1` if you use Corabase realtime features (WebSocket connections are terminated when instances scale down).
:::


## Changing the Base URL

If you want the admin to run at a sub-path (e.g. `/admin`), change the app's
`path` in `corabase.json`, and its `cms` with it:

```json title="corabase.json"
"admin": {
    "type": "static",
    "root": "frontend",
    "build": "npm run build --workspace frontend",
    "output": "frontend/dist",
    "path": "/admin",
    "cms": "/admin"
}
```

`cms` is where the CMS is, which Corabase Cloud links to, and it has to be inside
the app's `path`. The scaffold sets both to `/`, so moving `path` alone is
refused — the CMS would be at `/`, outside an app that now starts at `/admin`.

To give the admin a hostname of its own instead of a sub-path, make `path` a
full URL — `"path": "https://admin.example.com"` — and leave `cms` at `"/"`.
The admin then answers only on that hostname, and not on the project's own
address, so it is unreachable until the hostname's DNS verifies. The API stays
at `/api` on that hostname too. See
[An app on its own hostname](/docs/architecture/apps-and-repositories/#an-app-on-its-own-hostname)
for how requests are matched and what a Corabase Cloud deploy does with the
hostname.

`corabase build` passes `path` to Vite as `base` (via `CORABASE_APP_BASE`), Vite gives
it back as `import.meta.env.BASE_URL`, and the scaffold's `main.tsx` already
feeds it to the router — so the assets, the routes and the server all agree
without the prefix being written down three times:

```tsx title="frontend/src/main.tsx"
// At "/" this is "".
const basename = import.meta.env.BASE_URL.replace(/\/$/, "");

const router = createBrowserRouter([
    {
        path: "/*",
        element: <App/>
    }
], { basename });
```

Keep the admin on a **data router** — `createBrowserRouter` with
`<RouterProvider>`, as the scaffold does. Under it, a record with unsaved
changes also stops in-app navigation (a link in the drawer, the browser's back
button) and asks first, through `useBlocker`, which only a data router
provides.

The admin also
runs under a plain `<BrowserRouter>`. There the unsaved-changes guard falls
back to the browser's own leave-page prompt, which covers a reload, closing the
tab or typing a URL; navigating inside the app goes ahead without asking.

**Backend** — if you move the API too, update its base path:

```typescript no-verify
await initializeRebaseBackend({
    // ...
    basePath: "/admin/api"
});
```

:::note[Mounting without a router `basename`]
The `basename` approach above is the recommended one — react-router strips the
prefix from the location, so the admin works unchanged. If instead you embed the
admin inside a **path-prefixed route** of a larger app (e.g. `<Route path="/admin/*">`)
with no `basename`, the current path keeps its `/admin` prefix. Tell the CMS about
it so URL⇄table resolution accounts for the prefix — otherwise views hang on a
spinner with no data fetch:

```tsx
<RebaseCMS tableCustomizations={tableCustomizations} basePath="/admin" />
```

Set **either** the router `basename` **or** `RebaseCMS basePath` — not both, or the
prefix is applied twice.
:::

### Product App + Admin in One Deployment

The common reason to move the admin to `/admin` is shipping your **own product app**
at the root of the same deployment. A single Vite entry can serve both, split by URL,
so each app is lazy-loaded and product visitors never download the admin bundle:

```tsx title="frontend/src/main.tsx"
const isAdmin = window.location.pathname.startsWith("/admin");

const ProductApp = lazy(() => import("./App"));
const AdminApp = lazy(() => import("./AdminApp"));

const router = isAdmin
    // The admin lives under /admin, and `basename` is how the router is told.
    ? createBrowserRouter([{ path: "/*", element: <AdminApp/> }], { basename: "/admin" })
    : createBrowserRouter([{ path: "/*", element: <ProductApp/> }]);

root.render(<RouterProvider router={router}/>);
```

One router for both halves: the admin is better off on a data router, which
lets unsaved changes stop in-app navigation, and there is no reason for the
product app to be on a different one.

The backend needs no changes for this pattern — the API stays at `/api` and the SPA
catch-all serves `index.html` for both `/` and `/admin/*`.

## Next Steps

- **[Backend Overview](/docs/backend)** — Full backend configuration
- **[Storage Configuration](/docs/backend/storage)** — S3 setup for production
