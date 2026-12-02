---
name: corabase-cloud
description: Guide for deploying and operating a project on Corabase Cloud — creating a project, attaching a managed or bring-your-own database, environment variables, extensions, domains, logs and rollbacks — and for connecting Claude to every Corabase project, Cloud or self-hosted, through the Corabase connector (`cora cloud connect`). Use this when the user wants to ship to Corabase Cloud, is debugging a cloud deployment, or wants Claude connected to their projects. For self-hosting, Docker or Kubernetes, use corabase-deployment instead.
---

# Corabase Cloud

Corabase Cloud is the hosted control plane at [app.corabase.dev](https://app.corabase.dev).
It runs your project as one container per app on Kubernetes, serves it at
`https://<subdomain>.rebase.website`, and gives it a managed PostgreSQL database.

<!-- docs-verify: ignore -->
Everything here is driven by `cora cloud <command>`. There is no bare
`corabase deploy` or `corabase login` — every cloud command lives under the `cloud`
namespace, and a mistyped one exits 1.

> **⛔ AGENT RULE — read this first.** Never run `cora cloud deploy`,
> `cora cloud projects create`, `cora cloud projects delete`, `cora cloud projects transfer`,
> `cora cloud rollback`, `cora cloud stop` or any other command that changes
> the hosted platform unless the user asked for it **in the current
> conversation**. Everything in this skill is safe to *read*
> (`status`, `logs`, `deployments`, `env list`, `debug`); the rest is the user's
> call. When in doubt, print the command for them to run.

---

## The first deploy, in order

```bash
cora cloud login
cora cloud billing setup     # once per organization
cora cloud projects create --name "My App" --subdomain my-app --link --yes   # creates billable resources: it asks first, --yes answers
cora cloud deploy
```

`billing setup` attaches a card to the organization, once. Without one the
control plane answers a deploy with 402, so `deploy` refuses before it builds
(`code: payment_required`).

`projects create` attaches a **managed database** in the same call. That is the
step that used to be missing, and its absence is the single most expensive trap
on this platform — see the next section.

Already have a project, or created one in the console?

```bash
cora cloud link --project my-app     # link this directory
cora cloud status                    # what is this project waiting for?
```

### If you passed `--db none`, or the project predates this behaviour

```bash
cora cloud db create --type managed
cora cloud deploy
```

### What the deployed URL actually serves

One container per app. The backend container handles:

- **`/api/*`** — the data API, auth, realtime, storage
- **everything else** — your built frontend as a static SPA (via `serveSPA()`)

The admin panel is part of a frontend, not a service of its own, so where it
appears depends on what your frontend is — and on whether `corabase.json` gives
the app that holds it a hostname of its own:

| Project type | What the root URL shows | Where the admin is |
|---|---|---|
| Default scaffold (`cora init`) | The admin panel itself (login) | `/` — the frontend **is** the admin |
| Custom product frontend | Your product app | Wherever you mount it — commonly `/admin` |
| Admin as its own app with `"path": "https://admin.example.com"` | Your product app | `https://admin.example.com/`, once its DNS verifies — see [Multi-app projects](#multi-app-projects) |
| Backend-only (`cora init --headless`) | Nothing (API only) | Not deployed |

The `cms` field of the app in `corabase.json` is what the console's *Open CMS*
link points at; on an app with a hostname it is a path on that hostname.

> **IMPORTANT FOR AGENTS:** Every Cloud project runs with `NODE_ENV=production`,
> where the first account to register is **not** promoted to admin. A Cloud
> project needs no admin set up for that: its owners and admins (the owning
> organization's `owner` and `admin` roles) open the admin panel from the
> project's page in the console — **Open CMS**, or the admin's own
> **Continue with Corabase Cloud** — and are signed in as `admin`, the account
> created on first use. Send the user there; do not ask them for
> `CORABASE_ADMIN_EMAIL` / `CORABASE_ADMIN_PASSWORD`, and **never choose those values,
> or register an account, on the user's behalf.** The env pair still works on
> Cloud for an admin that is not an organization member.

---

## ⚠️ A project with no database never deploys, and never says so

This is the failure this skill exists to prevent. Read it before acting on any
`status` output.

A project created without a database is written `status: "provisioning"` and
sits there **forever**. Nothing is provisioning. The platform is waiting for
`cora cloud db create`, and the word "provisioning" says the opposite.

`status` answers this directly. Use these two fields and nothing else to decide
whether to wait:

```bash
cora cloud status --json
```

```json
{
  "status": "provisioning",
  "blockedOn": "no_database",
  "nextAction": "cora cloud db create --type managed"
}
```

| `blockedOn` | Meaning | What to do |
|---|---|---|
| `null` | The platform is genuinely working | **This is the only value you may poll on.** |
| `no_database` | No database attached | Run the `nextAction` — this state never resolves itself |
| `never_deployed` | Database attached, nothing shipped | `cora cloud deploy` |
| `last_deploy_failed` | The last deploy failed — in its build, or booting after it | The `nextAction`: `cora cloud logs` (the build log), or `cora cloud logs --runtime` when it died booting; fix, deploy again |
| `database_unreachable` | Attached but not answering | `cora cloud db test` |

> **IMPORTANT FOR AGENTS:** Never poll `status` while `blockedOn` is non-null.
> The value cannot change on its own, so there is no timeout short enough to be
> wrong and none long enough to be right. Run `nextAction`, or stop and report it.

---

## The managed database

Managed PostgreSQL is **CloudNativePG running in-cluster**, not Cloud SQL or
RDS. Every managed database is a CloudNativePG cluster of the project's own, in
the project's own namespace — no other tenant shares it (the shared pool tier is
retired). Three consequences follow, and each one changes what you should do.

### 1. It does not exist until the first deploy

`cora cloud db create` writes a record. The Postgres cluster, the namespace
and the credentials are created when the project first deploys.

So this is **expected, not a fault**:

```
$ cora cloud db test
✗ Failed to test database: secrets "postgres-app" not found
```

Do not debug it. Do not retry it. Deploy first; `db test` answers afterwards.
`cora cloud db create --wait` knows this and returns immediately for a managed
database rather than polling something that cannot appear yet.

### 2. Extensions restart this project's own database

```bash
cora cloud extensions list
cora cloud extensions enable vector      # `pgvector` is accepted as an alias
```

`extensions list` marks some with **⟳ restarts DB**. That restart is this
project's database and nothing else's — a single-instance database has no
standby to fail over to, so it is a write outage for as long as the restart
takes. The CLI refuses to do it without `--yes`. Never pass `--yes` to an
extension enable on the user's behalf.

### 3. When the managed database is not the right shape

```bash
# Your own PostgreSQL, anywhere
cora cloud db create --type byodb --connection-string "$DATABASE_URL" --wait
```

`byodb` is the right answer when the database has to be somewhere the platform
does not run. There is no longer a pooled tier to outgrow: every managed
database is already a CloudNativePG cluster of the project's own, sized with
`cora cloud compute set --db-cpu`, `--db-memory` and `--db-instances`
(`--storage` is the object-storage mode, not the database volume).

> **A project has exactly one database.** The platform reads its `databases`
> rows with `limit: 1` in three places, so a second row does not add a database —
> it makes it undefined which one the project deploys against. `db create`
> refuses with `code: database_exists` rather than creating one; detach the
> existing database first.

### Reading a database's real location

```bash
cora cloud db info            # host, port, database, username
cora cloud db info --reveal   # …and the password (never shown by default)
```

---

## Environment variables

```bash
cora cloud env list
cora cloud env set STRIPE_SECRET_KEY=sk_live_… --secret
cora cloud env unset OLD_KEY
cora cloud env pull            # write them into a local .env
cora cloud deploy              # variables apply at the NEXT deploy
```

Values are encrypted at rest and decrypted at deploy time. A change is
**pending** until the next deploy.

### Build-time variables cannot be set here — and the CLI will tell you

<!-- docs-verify: ignore -->
```
$ cora cloud env set VITE_GOOGLE_CLIENT_ID=1234.apps.googleusercontent.com
✗ VITE_GOOGLE_CLIENT_ID is read by your bundler at BUILD time, and project
  variables are applied at rollout — after the image is built. Setting it here
  would not reach the bundle.
```

(`--json` carries `code: build_time_variable`.)

This is correct and you should not force past it. `VITE_*`, `NEXT_PUBLIC_*`,
`PUBLIC_*` and `REACT_APP_*` are **inlined into the JavaScript by the bundler**
before the image exists. Setting one here produces a variable that is present in
the container and `undefined` in the bundle — nothing fails, the deploy
succeeds, and the app breaks in the browser several steps away from the cause.

A managed deploy builds the frontend on your machine, so put them where that
build reads them — the shell that runs `cora cloud deploy`, or an env file
Vite loads (the scaffold's `vite.config.ts` sets `envDir` to the project root):

```bash
# .env.production at the project root — committed, read by the bundler at build time
VITE_GOOGLE_CLIENT_ID=1234.apps.googleusercontent.com
```

`VITE_API_URL` is the exception: the deploy builds every static app with it
taken from the shell, blank (same origin) when unset, so a value in an env file
never wins. Same origin is right for an app the backend serves; to point at
another origin, run `VITE_API_URL=https://… cora cloud deploy`.

`--force` exists for the rare app that genuinely reads such a name at run time.
Do not reach for it to make an error go away.

### Names the platform owns

These are set for every project and cannot be overridden — `env set` refuses
them with `code: env_var_key_reserved`:

`DATABASE_URL` · `DATABASE_DIRECT_URL` · `DATABASE_READ_URL` · `JWT_SECRET` ·
`CORABASE_SERVICE_KEY` · `PORT` · `NODE_ENV`

…and the runtime-topology names the platform pins on every pod (`CORABASE_ROLE`,
`TRUSTED_PROXY_HOPS`, `CORABASE_RATE_LIMIT_STORE`, `CORABASE_CRON_SCHEDULER`,
`CORABASE_JOB_WORKERS`, `CORABASE_MCP_ENABLED`, …). The refusal lists every reserved
name. `CORABASE_SERVICE_KEY` cannot be set, but an owner or admin can read it with
`cora cloud env reveal CORABASE_SERVICE_KEY`.

Names that merely look similar (`MY_DATABASE_URL`, `JWT_SECRET_KEY`, `PORTAL`)
are yours to set.

---

## Deploying

```bash
cora cloud deploy                          # the repository's backend
cora cloud deploy web                       # a named app
cora cloud deploy --message "add search"    # label the release
cora cloud deploy --timeout 600             # bound the wait, in seconds
cora cloud deploy --no-follow               # return once the build is triggered
```

`deploy` **follows the build to a terminal state and exits non-zero if it
failed**. That is the default on every path — you do not need a poll loop, and
you should not write one. `--wait` is accepted as an explicit spelling of the
same thing.

It then **checks the new version is live** — each app's URL is probed for up to
`--live-timeout` seconds (default 60) — and ends on a summary listing every app,
its URL and whether it answers. Do not `curl` the app afterwards to find out;
read the last line. Relay the URLs to the user. A failure ends on one line naming
the app and the reason.

Which kind of deploy runs is decided by the repository, not by you:

| Situation | What happens |
|---|---|
| `corabase.json` declares `"runtime": "managed"` | A **bundle** deploy — the default for scaffolded projects |
| `--source .` | Uploads the directory and builds a container image |
| Neither | The control plane rebuilds the source it already holds (a git checkout, or an older upload) |

> **IMPORTANT FOR AGENTS:** `--source` on a managed project is **refused**,
> because a source build rewrites the project onto a container image and off the
> platform runtime. `--eject` overrides that refusal. Never pass `--eject` to
> get past this error — it is a one-way change to how the user's project runs.
> (It was spelled `--force` before 0.18.0, and no alias was kept: `--force` on
> `deploy` is now an unknown option.)

---

## Multi-app projects

One container can serve several apps at different paths. Declare them in
`corabase.json`:

```jsonc
{
  "corabase": "^1",
  "apps": {
    "backend": { "type": "backend", "runtime": "managed" },
    "site": {
      "type": "static",
      "root": "frontend",
      "build": "npm run build --workspace frontend",
      "output": "frontend/dist",
      "path": "/"
    },
    "admin": {
      "type": "static",
      "root": "admin",
      "build": "npm run build --workspace admin",
      "output": "admin/dist",
      "path": "/admin",
      "cms": "/admin"
    }
  }
}
```

`path` is a **build-time** input, not only a serving one. An app mounted at
`/admin` must be *built* for `/admin`, or `index.html` loads and every asset
404s — a blank page with nothing in the logs. `cora build` passes the value as
`CORABASE_APP_BASE`:

```ts no-verify
// admin/vite.config.ts
import { corabaseBackendGuard } from "@corabase/app/vitePlugin";

export default defineConfig({
    base: process.env.CORABASE_APP_BASE ?? "/",
    // Required beside a backend/: `cora build` refuses a frontend without it.
    plugins: [react(), corabaseBackendGuard()]
});
```

**And no absolute asset paths in `index.html`.** A hand-written
`<link rel="icon" href="/favicon.ico">` is not rewritten by the bundler's base,
so it resolves to the site root. Use the base-relative form:

```html
<link rel="icon" href="%BASE_URL%favicon.ico" />
```

The build refuses a misbuilt app rather than shipping a blank page:

<!-- docs-verify: ignore -->
```
"admin" is declared at /admin but its build emitted assets rooted at /.
    index.html references: /favicon.ico, /assets/index-a1b2.js
    The app would load a blank page. Set `base` from CORABASE_APP_BASE in its
    build config
```

### An app on its own hostname

A static app's `path` may be a full `https://` URL instead. The app then answers
only on that hostname, and every app without one keeps answering on all the
others:

```jsonc
"web": {
  "type": "static", "root": "frontend", "output": "frontend/dist",
  "path": "/"
},
"admin": {
  "type": "static", "root": "admin", "output": "admin/dist",
  "path": "https://admin.example.com",
  "cms": "/"
}
```

`admin.example.com` serves `admin`; the project's `*.rebase.website` host and
every other hostname serve `web`. Of the apps that may answer a request, the
longest path wins, and at an equal path the one naming the hostname wins. So
`"https://admin.example.com/cms"` takes only `/cms` on that hostname, and the
rest of `admin.example.com` goes to `web`.

What stays the same:

- **`/api` and the other backend paths answer on every hostname**, before any
  app. The admin calls the API on its own hostname; it needs no API URL or CORS
  change. `https://admin.example.com/api` is refused as a `path`, like `/api`.
- **The build uses the path part.** `https://admin.example.com` builds with
  `CORABASE_APP_BASE=/`.
- **`cms` is always a path** — the path on the app's hostname, inside its path
  part. The console's *Open CMS* link then points at `https://admin.example.com/`.
- **A hostname belongs to an app, not a route.** A CMS that is one route of a
  single SPA (`"cms": "/admin"` on `web`) stays at `/admin` on every hostname.
  To give it a hostname, it has to be an app of its own, with its own build.

What `cora cloud deploy` does with the hostname:

1. Registers it on the project — the same row `cora cloud domains add`
   writes. A hostname another project holds, or one under the platform's own
   domain, fails the deploy before rollout.
2. If its DNS is already published, verifies it; it is live when the deploy
   finishes, and the platform issues its TLS certificate.
3. If not, the deploy still succeeds and prints the records to create (a TXT
   for ownership, a CNAME to the project — an A at an apex) and the command to
   run afterwards:

```bash
cora cloud domains verify admin.example.com
```

Until it verifies, `admin` is reachable nowhere: the one hostname it answers on
does not reach the project yet. Removing the app from `corabase.json` does not
remove the hostname — `cora cloud domains remove` does.

> **IMPORTANT FOR AGENTS:** A deploy of a `corabase.json` with a URL `path`
> registers a custom domain on the project, which is a change to the hosted
> platform like `domains add` — the same "asked in this conversation" rule
> covers it. The DNS records are the user's to publish: hand them the records
> the deploy printed and the `verify` command, and do not poll `verify` in a
> loop — nothing changes until someone edits their DNS zone.

### A function at a path on a static app, and framing by another origin

`routes` on a static app serves a custom function's response at a path on the
app's own address — a sitemap, a feed, a server-rendered page — with no custom
runtime or proxy in front:

```jsonc
"site": {
  "type": "static", "root": "site", "output": "site/dist",
  "path": "https://www.example.com",
  "routes": [
    { "path": "/sitemap.xml", "function": "sitemap" },
    { "path": "/blog/*", "function": "blog" }
  ],
  "frameAncestors": ["https://admin.example.com"]
}
```

- The function sees the request as a call to `/api/functions/<name>` (same
  auth, scopes, rate limit, timeout); `/blog/*` matches `/blog` and everything
  under it and hands the function the rest of the path. The most specific
  route wins, and a route wins over a file of the same path in the build.
- Routes are served by the backend the app is folded into: `cora build`
  fails on a route naming a function the backend lacks, and
  `cora cloud deploy` refuses a static app with routes deployed on its own.
- `frameAncestors` adds origins to the app's `frame-ancestors` (default
  `'self'`), so a CMS on another hostname can preview the site in an iframe.
  Each entry is exactly one origin (`https://host[:port]`, or `http://` for
  localhost) — no wildcard, no path; anything else is refused before deploy.

### Redirects and clean URLs on a static app

```jsonc
"site": {
  "type": "static", "root": "site", "output": "site",
  "path": "https://www.example.com",
  "cleanUrls": true,
  "redirects": [
    { "from": "/blog/:slug", "to": "/posts/:slug", "status": 301 },
    { "from": "/docs/:path*", "to": "https://docs.example.com/:path*" }
  ]
}
```

- `cleanUrls` serves `x.html` at `/x`.
- In `from`, `:name` matches one segment and a trailing `:name*` the rest of
  the path. `to` is a path on the same address or an absolute URL. `status` is
  `301`, `302`, `307` or `308`; left out, `308`.
- `host`, `notHost` and `query` narrow a redirect to one hostname, every
  hostname but one, or a query string holding exact values.
- Redirects are checked in order, before any file of the build. A `routes`
  path stays the function's, and `/api`, `/health` and the backend's other
  paths are never redirected.
- `corabase.json` is refused when a redirect could never match, when two match
  the same requests, or when one loops onto its own `from`.
- `cora dev` serves them too for a static app with no build step.

Do not write a custom function or a proxy to redirect a path.

---

## Diagnosing a failed deploy

Work outward, cheapest first:

```bash
cora cloud status                  # blockedOn / nextAction first, always
cora cloud logs                    # the last build log
cora cloud logs --runtime          # the running container's log
cora cloud deployments list        # history: status, duration, trigger
cora cloud debug                   # read-only diagnosis of a misbehaving deploy
cora cloud metrics                 # live CPU / memory / disk, restarts, crash reasons
```

Recovering:

```bash
cora cloud rollback                # back to the last successful deploy
cora cloud cancel --yes            # stop an in-flight build
cora cloud restart --yes           # restart the running instances
```

### Telling a platform failure from a project failure

This distinction decides whether there is anything to fix in the code at all,
and getting it wrong is expensive.

**A `403` naming a `system:serviceaccount:` is a PLATFORM problem.** It means the
control plane's own Kubernetes credentials were refused. Nothing in the project
can grant them — not the collections, not `corabase.json`, not a deploy flag. The
CLI now says so:

<!-- docs-verify: ignore -->
```
$ cora cloud deploy
✗ Deploy failed: the platform's own cluster credentials were refused by Kubernetes.
  cronjobs.batch is forbidden: User "system:serviceaccount:rebase-control-plane:control-plane"
  cannot create resource "cronjobs" in API group "batch" in the namespace "tenant-my-app"
  This is a platform-side permission, not something your project can grant.
  Nothing in your code, collections or deploy flags will change it —
  report it with the message above rather than retrying or changing the project.
```

> **IMPORTANT FOR AGENTS:** On `platform_permission_denied`, **stop and report**.
> Do not retry. Do not delete cron jobs, functions or collections to see whether
> they are the cause — they are not, and you will delete working code. This
> happened: three cron jobs were removed from a real project to A/B a
> `cronjobs.batch` 403, and the 403 was unrelated to all three.

Add `--debug` to any failing command to get the untouched error body (on stderr,
so it never corrupts `--json` output):

```bash
cora cloud deploy --debug
```

For a platform admin, one command answers the whole question:

```bash
cora cloud clusters verify <cluster-id> --baseline
```

It reports `permissions.allowed` and `permissions.denied`, which is what names a
missing RBAC grant directly. It exits non-zero when the verdict is `unusable`.

---

## Domains

```bash
cora cloud domains list
cora cloud domains add app.example.com     # prints the DNS records to create
cora cloud domains verify app.example.com  # once DNS has propagated
cora cloud domains remove app.example.com
cora cloud domains primary example.com          # the canonical one links are built from
cora cloud domains redirect www.example.com     # answer it with a 308 to the primary
cora cloud domains redirect www.example.com --off
```

TLS is issued automatically once verification passes.

Every verified domain serves the project as itself, and two domains are two
origins: Google sign-in (`origin_mismatch`), cookies and passkeys each work on
one and fail on the other. When a project answers on both an apex and `www.`,
make one `primary` and `redirect` the other — a permanent redirect (308) that
keeps the path and the query. It is per domain and off by default, so an `api.`
host beside the site keeps serving; it takes effect while the domain is
verified and another one is primary, and never applies to a domain an app is
served on. Like `domains add`, it changes the hosted platform: only when the
user asked.

A deploy also registers every hostname `corabase.json` gives a static app as its
`path`, and verifies it when the records are already there — see
[An app on its own hostname](#an-app-on-its-own-hostname). Those hosts show up
here like any other.

---

## Resources and cost

There are no plan tiers. A project is priced by the resources it reserves, and
each one is a dial:

```bash
cora cloud compute                       # what this project reserves, and €/month
cora cloud compute set --cpu 500m --memory 1Gi
cora cloud compute set --db-instances 2 --db-memory 4Gi
cora cloud compute set --autoscale-max 5 --autoscale-cpu-target 70
```

`compute` itemises the monthly quote line by line. Empty means the platform
default.

`cora cloud resources` is a different question: what the platform holds for
the project against what its code declares — each database and bucket, whether
the last deploy still declares it, whether the platform made it. A deploy never
removes a provisioned database when its declaration goes; it keeps, binds and
bills it until `cora cloud resources prune database <key>` (asks; `--yes`
off a terminal). Do not prune unasked.

---

## Output is JSON whenever stdout is not a terminal

Every `cora cloud` command switches to machine-readable output when stdout is
piped or redirected, when `--json` is passed, or when `CORABASE_JSON=1` is set.
**An agent running these through a shell always gets JSON**, never the
human-formatted output.

The one exception is `cora cloud deploy`, which prints its summary even when
piped, because the person you are working for needs its URLs and its live/not-live
line. Pass `--json` to get one object instead (`apps`, `hosts`, `live`,
`liveChecks`, `durationMs`, `deploymentId`).

The contract is **one JSON value on stdout and nothing else**. Narration,
warnings and errors go to stderr, so `stdout | jq` is always safe.

```bash
cora cloud status --json | jq -r '.blockedOn // "ready"'
```

Failures are JSON too, and carry a stable `code`:

```json
{ "error": { "message": "…", "code": "platform_permission_denied", "platform": true } }
```

To see the human output from a non-interactive shell, wrap the call:

```bash
script -q /dev/null cora cloud status
```

---

## Discovering flags

`--help` prints a page and never runs the command. It works per action, not just
per group:

```bash
cora cloud --help
cora cloud projects create --help
cora cloud deploy --help
cora cloud db create --help
```

Piped, `--help` returns a structured description of the command — usage,
every flag, notes and examples — which is the right way for an agent to discover
a command it has not used before.

---

## CI and agents: `CORABASE_TOKEN`

A token acts as the account that created it, narrowed to a few capabilities on
one project (or, for `billing`, `audit` and `notifications`, one organization). Create it from a signed-in terminal, then give it to CI as
`CORABASE_TOKEN`:

```bash
cora cloud tokens create --project shop --can deploy,logs --expires-in 90
# → export CORABASE_TOKEN=rk_live_…   (printed once)
```

- With `CORABASE_TOKEN` set, every `cora cloud` command authenticates with it and
  never reads or writes the stored `cloud login` session. `cora cloud whoami`
  then shows what the token may do and on which project.
- `--can` takes `deploy`, `logs`, `env`, `database`, `backups`. Each becomes
  scopes narrowed to that project (`project:deploy:<id>`, …) plus the data and
  function scopes the commands call. The token is a personal API key on the
  control plane: it never holds more than its account does when used.
- `--can` also takes `billing`, `audit` and `notifications`, which act on one
  organization: `--org <id>`, else the project's organization, else the selected
  one. Reading the audit log needs `--can audit`.
- A token cannot `tokens list` / `create` / `revoke` — those need the signed-in
  session (`session_required`). No capability grants a backup restore or a PITR
  `restore` / `cutover`: those stay with a signed-in owner or admin.
- `token_rejected` means the token expired, was revoked, or is for another
  control plane. Create a new one; do not fall back to a password.

## Connecting Claude to every project

One hosted MCP connector reaches all of the user's projects: `https://app.corabase.dev/mcp`.

1. In Claude: **Settings → Connectors → Add custom connector**, that URL, sign in
   with the Corabase account. Every Cloud project of their organizations is there.
2. For each **self-hosted** server, once:

   ```bash
   cora cloud connect https://their-app.com
   ```

   It adds the server to the account and prints `CORABASE_PLATFORM_TOKEN_KEY` and
   `CORABASE_PLATFORM_TOKEN_AUDIENCE`. They go on **that server** (in its folder the
   command offers to write them to `.env`); after a restart the command sees it
   answer and prints `Connected`. Rerunning it is safe and reports the state.

Then Claude names any of them by name or host. On a self-hosted instance the
connector reads and changes data, reads the schema and runs cron jobs; deploys,
env vars and logs are Cloud-only and it says so. The server needs Corabase 0.28.1
or later at a public https address; adding one needs the organization's owner or
admin role. `cora cloud connect --list` shows them, `--remove <url>` takes one
out.

## Command reference

| Command | What it does |
|---|---|
| `cora cloud login` / `logout` / `whoami` | Session |
| `cora cloud tokens list` / `create --can …` / `revoke <id>` | Tokens for CI and agents (`CORABASE_TOKEN`) |
| `cora cloud use` | Select the active organization |
| `cora cloud link` / `unlink` / `open` | Link this directory to a project |
| `cora cloud connect <url>` / `--list` / `--remove <url>` | Add a self-hosted server to the Corabase connector in Claude |
| `cora cloud init --claim` | A live backend with no account, and a link to claim it within 72 hours |
| `cora cloud claim` | That link again, and how long is left |
| `cora cloud projects list` / `create` / `info` / `delete` | Projects |
| `cora cloud db list` / `create` / `info` / `connect` / `test` | Databases (`connect` tunnels a local port to it; owner or admin) |
| `cora cloud db query [sql] [--file <path>]` | Run SQL on the managed database with no local `psql`; a file runs as one script and stops at the first error. Owner or admin. `COPY … FROM STDIN` is refused |
| `cora cloud db backup list` / `create` / `restore` / `status` / `download` | Backups |
| `cora cloud db pitr status` / `restore` / `cutover` / `discard` | Point-in-time recovery |
| `cora cloud deploy` / `logs` / `deployments list` | Ship and observe |
| `cora cloud deploy --git [<branch>]` | Build on the control plane from the connected repository (on the managed runtime it needs `--eject`) |
| `cora cloud deploy-hooks` / `create` / `revoke <id>` | Secret URLs a git host or CI calls to deploy; `create` prints the URL once |
| `cora cloud alerts` / `ack <id>` / `snooze <id> --hours <1-168>` | The project's incidents |
| `cora cloud previews` / `previews delete <name>` | Builds served at their own address by `deploy --preview` |
| `cora cloud rollback` / `cancel` | Recover |
| `cora cloud start` / `stop` / `restart` / `status` / `metrics` / `debug` | Operate; `metrics --runtime` is requests, errors and latency per surface, `--history` over time |
| `cora cloud sleep` / `sleep on [--after 15m\|30m\|1h\|4h]` / `off` / `wake` | Sleep when idle. Asleep, the project holds no CPU or memory, scheduled jobs and background work do not run, and the next request wakes it (up to about a minute) |
| `cora cloud cron` | The deployed app's cron jobs and their runs. Read-only |
| `cora cloud env list` / `set` / `unset` / `reset` / `reveal` / `pull` | Configuration |
| `cora cloud domains list` / `add` / `verify` / `remove` / `primary <domain>` / `redirect <domain> [--off]` | Custom domains; `primary` makes a verified one canonical, `redirect` answers another with a 308 to it |
| `cora cloud extensions list` / `enable` / `disable` | Postgres extensions |
| `cora cloud settings show` / `set` | Name, branch, repo, subdomain, `--studio on\|off` (Studio access, which `--project` commands and `cloud guests` go through) |
| `cora cloud compute` / `compute set` | What it reserves, and what it costs |
| `cora cloud resources` / `resources prune database <key>` | What the platform holds against what the code declares |
| `cora cloud storage` / `storage create <bucket>` / `delete <bucket>` / `keys [create\|rotate\|revoke]` / `usage` / `limit [GB]` / `cors <bucket>` / `import` / `attach` | Corabase Storage (S3-compatible buckets and keys; a key's secret is printed once), and your own bucket with `attach` |
| `cora cloud notifications` / `add <url>` / `test <id>` / `remove <id>` | Deploy, backup, billing and usage events to Slack, Discord or any URL |
| `cora cloud orgs list` / `create` / `rename` / `delete` / `members` | Organizations |
| `cora cloud access` / `invite <email> --role admin\|developer\|viewer` / `role` / `remove` / `invites` | Who reaches one project, and whether the role comes from the organization or the project |
| `cora cloud billing` / `billing setup` / `billing checkout` / `billing email <address>` | Card on file, and where invoices go |
| `cora cloud usage` / `usage org` | Requests used this month against the allowance, and the overage so far |
| `cora cloud activity` | The organization's audit log, newest first |
| `cora cloud app-key` / `app-key rotate` | The app key `init --claim` wrote; owners and admins |
| `cora cloud service-key` / `service-key rotate` | `CORABASE_SERVICE_KEY`; owners and admins |
| `cora cloud clusters` / `clusters add` / `clusters verify` | Platform admin |

`cora cloud webhooks` is retired: it exits 1 with `command_retired`. For a POST
when rows of your own tables change, use a `WebhookDispatcher` in app code.

Global flags on every one of them: `--project, -p <slug>`, `--json`,
`--url <origin>`, `--yes, -y`, `--debug`.

Destructive commands ask first (`env unset`, `compute set` with its price
quote, `settings set --subdomain`, `db access enable`, `projects create`,
`orgs members role`, `orgs invites revoke`, …). With no terminal, or under
`--json`, they refuse with `confirmation_required`; `--yes` answers for a
script. A command whose control-plane route is not deployed answers
`not_served` instead of a bare 404.

The app's own data, users, cron, logs, functions and files are not under
`cora cloud`: `cora data`, `cora users`, `cora cron`, `cora logs`,
`cora functions`, `cora storage` and `cora api` take `--project <slug>`
and go through the console's Studio proxy (see the **`corabase-basics`** skill:
`../corabase-basics/references/cli-commands.md`).

---

## ⛔ Agent rules

**Never run a command that changes the hosted platform unless the user asked in
the current conversation.** That includes `deploy`, `projects create`,
`projects delete`, `projects transfer`, `db create`, `env set`, `domains add`, `rollback`, `stop`,
`restart`, `compute set`, `extensions enable`, `tokens create` / `tokens revoke`
and `connect` / `connect --remove`.

**Never pass these to get past an error:**

| Flag | What it actually does |
|---|---|
| `--eject` on `deploy` | Moves the project off the managed runtime onto a container image. One-way. |
| `--force` on `env set` | Stores a build-time variable that will silently never reach the bundle |
| `--yes` on `extensions enable/disable` | Restarts the project's database — a write outage while it comes back |
| `--yes` on `projects delete` | Deletes the project |
| `--yes` on `projects transfer` | Hands the project, and its bill, to another organization |

**Never retry or "fix" a `platform_permission_denied`.** Report it.

**The local MCP tools `corabase_cloud_deploy` (production), `corabase_cloud_env_set`
(production), `corabase_cloud_rollback` and `corabase_cloud_provision` take
`confirm: true`.** Without it they answer what they would do and do nothing.
Show that plan to the user and call again with `confirm: true` only after they
agree — never set it on the first call. A preview deploy and a preview variable
need none.

**Safe to run unasked:** `status`, `logs`, `deployments list`, `env list`,
`resources`, `compute`, `metrics`, `debug`, `db info`, `domains list`, `extensions list`,
`connect --list`, and any `--help`.

---

## Related skills

- **corabase-deployment** — Docker, Kubernetes, AWS/GCP/Azure/Hetzner, Railway,
  Render, and the `serveSPA()` / health-check / graceful-shutdown details that
  apply to every deployment target including this one.
- **corabase-basics** — project layout, `corabase.json`, the CLI in general.
- **corabase-backend-postgres** — schema, migrations, `cora db push`.

## References

- **Documentation:** [corabase.dev/docs](https://corabase.dev/docs)
- **Console:** [app.corabase.dev](https://app.corabase.dev)
- **Apps and repositories:** `website/src/content/docs/docs/architecture/apps-and-repositories.md`
- **Cloud CLI source:** `packages/cli/src/commands/cloud/`
