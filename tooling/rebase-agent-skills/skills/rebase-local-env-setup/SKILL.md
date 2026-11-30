---
name: rebase-local-env-setup
description: Bare minimum INITIAL setup for getting started with Corabase — Node.js and pnpm, and nothing else. Use ONLY for first-time setup. For updating or troubleshooting an existing environment, use the rebase-basics skill instead.
---

# Corabase Local Environment Setup

Everything a Corabase project needs to run is **Node.js and pnpm**. There is no
database to install, no Docker to start and no connection string to write:
`corabase dev` starts a managed PostgreSQL for the project when `DATABASE_URL` is
unset, which is how `corabase init` leaves it.

> **IMPORTANT FOR AGENTS:** This skill is for INITIAL setup only. For day-to-day
> development, CLI commands, the schema workflow and troubleshooting, use the
> `rebase-basics` skill instead.

> **IMPORTANT FOR AGENTS:** Do not install PostgreSQL, start a Docker container
> or write a `DATABASE_URL` "to get started". Every one of those is a step the
> managed database exists to remove, and a `DATABASE_URL` you set is never
> overridden — so writing one is how a project ends up pointed at a database
> nobody meant to use.

## What a scaffolded project looks like

`corabase init <name>` writes a pnpm workspace. There is no monorepo to clone and
no `app/` directory:

```
<project-root>/
├── frontend/             # React admin panel (Vite); src/cms/ customizes how tables look
├── backend/
│   ├── schema/           # The tables: defineTable files, exported from index.ts
│   ├── functions/        # Custom backend functions, one file per function
│   │                     # (add crons/ for scheduled jobs, one file per job)
│   └── storage.ts        # storageAuthorize: who may read/write which files
├── scripts/              # Standalone SDK scripts
├── .rebase/              # Dev-server state and the managed database's data
├── corabase.json           # Which apps this project deploys, and how
├── .env                  # Written by `corabase init`; DATABASE_URL commented out
├── .env.example          # Every variable, documented inline
├── docker-compose.yml    # Self-hosting (PostgreSQL + the runtime) — not needed to develop
├── pnpm-workspace.yaml
└── package.json
```

## 1. Verify Node.js

- **Action**: Run `node --version`.
- **Required**: Node.js **>= 22.22.0** — what a scaffolded project's `package.json` `engines`
  declares. Not a recommendation: an older runtime fails at install.
- **Handling**: If Node.js is missing or below that:

  **Recommended: Use a Node Version Manager**

  **For macOS or Linux:**
  1. Guide the user to the [official nvm repository](https://github.com/nvm-sh/nvm#installing-and-updating).
  2. Request the user to manually install `nvm` and reply when finished. **Stop and wait** for the user's confirmation.
  3. Make `nvm` available in the current terminal session:
     ```bash
     source ~/.zshrc   # For Zsh
     source ~/.bashrc  # For Bash
     ```
  4. Install Node.js:
     ```bash
     nvm install 22
     nvm use 22
     ```

  **For Windows:**
  1. Guide the user to download and install [nvm-windows](https://github.com/coreybutler/nvm-windows/releases).
  2. Request the user to manually install and reply when finished.

## 2. Verify pnpm

A new Corabase project is a pnpm workspace, or an npm one when pnpm is missing or
the developer chose npm. In an existing project, use the manager whose lockfile
is there (`pnpm-lock.yaml` or `package-lock.json`), and skip this step for an
npm project.

- **Action**: Run `pnpm --version`.
- **Handling**: If pnpm is not installed:
  ```bash
  npm install -g pnpm
  ```
- **Verify**: Run `pnpm --version` again to confirm.

## 3. The database — there is nothing to do

With `DATABASE_URL` unset, `corabase dev` starts a **managed PostgreSQL (PGlite)**
for this project, with its data under `.rebase/`. It then generates the Drizzle
schema from the project's collections and creates the missing tables at boot.
The first run needs no schema command.

**There is no `corabase db push` step for a first run.** Boot's additive apply is
the development loop; see `rebase-basics` for what it deliberately leaves alone.
For those changes `db push` works on the managed database too (0.25+): it plans
with [Atlas](https://atlasgo.io/), which needs a second empty database to
compare against, and the CLI starts a throwaway in-memory one for the command.
On 0.24 and earlier it refuses the managed database.

`corabase db url` prints whichever database is in use, managed or not.

### Only if the user asks for their own PostgreSQL

Uncomment `DATABASE_URL` in `.env` and point it at a database you run:

```bash
DATABASE_URL=postgresql://username:password@localhost:5432/your_database
```

A `DATABASE_URL` that is set always wins, and one pointing anywhere other than
this machine is left alone entirely. The migration commands (`corabase db push`,
`corabase db generate && corabase db migrate`) work on either; on 0.24 and earlier
they need your own database. What your own database adds is real concurrency
and `corabase db branch`, which the managed one refuses.

The scaffold ships a `docker-compose.yml` if a container is what the user wants:

```bash
docker compose up -d db
```

> The compose service uses `pgvector/pgvector`, not stock `postgres`. It is the
> Postgres image with the `vector` extension built in, and a
> `{ type: "vector" }` property compiles to `VECTOR(n)`, which stock Postgres
> answers with `type "vector" does not exist` — a boot failure whose cause is an
> image.

> **A managed database (Neon, Supabase, RDS, Cloud SQL…) that answers
> `self-signed certificate`.** Corabase's Node driver reads `sslmode=require` as
> "verify the certificate", where `psql` reads it as "encrypt only", so a URL
> `psql` accepts stops boot and `corabase db push`. Use `sslmode=no-verify`
> (encrypted, unverified; Corabase passes it to Atlas, `pg_dump` and `psql` as
> `require`), or `sslmode=verify-full&sslrootcert=/path/to/ca.pem` with the
> provider's CA. `uselibpqcompat=true&sslmode=require` also works; Corabase drops
> `uselibpqcompat` before handing the URL to libpq tools. Changing `.env` is the
> user's call: propose the URL, do not write it unasked.

`corabase dev --docker` uses that container instead of the managed database;
`corabase dev --no-db` starts neither and expects you to set `DATABASE_URL`.

## 4. Environment variables

`corabase init` already wrote `.env` from `.env.example`, with `DATABASE_URL`
commented out. Nothing else is required for a first run — `JWT_SECRET` and the
ports have working development defaults.

| Variable | Notes |
|---|---|
| `DATABASE_URL` | **Leave it unset** for the managed database. Set it and yours wins, always. |
| `JWT_SECRET` | Must be ≥ 32 characters. `corabase init` writes one. Left empty, dev mode generates one and caches it in `.rebase-dev-secrets.json`, so sessions survive a restart; only where that file cannot be written is it ephemeral (boot warns), and every restart then signs everyone out. |
| `PORT` / `VITE_API_URL` | `PORT` is what `corabase start` binds; `corabase dev` derives its ports from the project path and ignores the `.env` value (a `PORT` in the shell still counts). Leave `VITE_API_URL` empty unless the API is on another origin: it is baked in at build time, and `corabase dev` injects its own. |
| `FRONTEND_URL` | Used in password-reset and verification emails. |

> **WARNING FOR AGENTS:** `corabase dev` binds ports **derived from the project's
> path**, not 3001/5173, so several Corabase projects can run side by side. Use the
> two URLs `corabase dev` prints. Pin one with `corabase dev --port 3001`.

## 5. Install dependencies

From the project root:

```bash
pnpm install
```

That installs the workspace: `frontend` and `backend`.

**On Windows**, `@ariga/atlas` has no Windows build, so the scaffold declares
it under `optionalDependencies` and the install skips it. Everything runs
except `corabase db push`, `db generate` and `db migrate`, which need Atlas's own
`atlas.exe` on `PATH` (the CLI and `corabase doctor` say so, and link to the
[Windows guide](https://corabase.dev/docs/getting-started/windows/)). A project
scaffolded before 0.33 declares it under `dependencies`, and `pnpm install`
fails with `ELIFECYCLE`: move it to `optionalDependencies` in
`backend/package.json`, then install again. WSL2 avoids all of it.

## 6. Start the development server

```bash
pnpm run dev
```

This is `corabase dev`. It starts the managed database (if `DATABASE_URL` is
unset), applies the schema, and runs both halves with hot reload:

- **Backend** — REST API, auth, storage, WebSocket
- **Frontend** — the Corabase admin panel

The project's other scripts are `pnpm run build`, `pnpm run start`,
`pnpm run schema:generate`, `pnpm run schema:introspect`, `pnpm run db:push`,
`pnpm run db:generate`, `pnpm run db:migrate`, `pnpm run generate:sdk`,
`pnpm run skills:install`, `pnpm run example` and `pnpm run deploy`
(`corabase cloud deploy` — never run it unasked).

## References

- **Documentation:** [corabase.dev/docs](https://corabase.dev/docs)
- **GitHub:** [github.com/rebasepro/rebase](https://github.com/rebasepro/rebase)
- **Env reference:** the project's own `.env.example`, written by `corabase init`
- **CLI reference:** `corabase --help`, and the tables in the `rebase-basics` skill
