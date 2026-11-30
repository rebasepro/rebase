# Corabase AI Coding Rules

This is a **headless** Corabase project: a REST API, auth, storage and realtime over your PostgreSQL database, with no admin panel. There is no `backend/schema/` and no generated schema — the server reads the database schema at boot and serves each table that has row-level security enabled. `README.md` shows the SQL.

`.mcp.json` in this directory wires the Corabase MCP server up already — no login, no token: it reads `.rebase/state.json` while `pnpm dev` is running. For the full skills (auth, RLS, functions, storage, deployment), run `pnpm skills:install`, or `corabase skills install --agent <claude|cursor|windsurf|gemini|codex|kiro|copilot>` to pick one.

## Commands

| Command | What it does |
|---|---|
| `pnpm dev` | The backend and the managed development database, together |
| `corabase db url` | Print the connection string in use — it pipes straight into `psql` |
| `pnpm db:migrate` | Apply the migration files in `backend/drizzle/migrations`, on the managed development database or your own PostgreSQL. A headless project declares no tables, so nothing writes those files for it — `corabase db generate` has no schema to generate from — and until you add one there is nothing to apply. A file you write by hand needs `pnpm exec atlas migrate hash --dir file://drizzle/migrations`, run in `backend/`, before it applies |
| `pnpm schema:introspect` | Existing tables → `defineTable(...)` files in `backend/schema/`. That directory makes the code the schema; see rule 1 |
| `pnpm generate:sdk` | Regenerate the typed client from `backend/schema/` — so in a headless project it has nothing to read until you introspect. Once there are tables there, `pnpm dev` does this on start and on every save; the script is for CI and for when `pnpm dev` is not running |
| `pnpm build` then `pnpm start` | Build the deployable bundle, then run it |
| `pnpm skills:install` | Install the Corabase skills for your assistant |
| `pnpm example` | Run `scripts/example.ts` against the running backend: lists the tables and reads a few rows through the SDK |
| `corabase doctor` | Checks the environment and the database connection — run this before guessing |
| `corabase resources --write` | After declaring a database, bucket or topic in `backend/resources.ts`: regenerate `rebase.resources.json` and commit it (`pnpm build` does this too) |
| `pnpm deploy` | Deploys this project. Never run it; see below |

## Never

- **Never deploy.** `pnpm deploy`, `corabase cloud deploy`, `firebase deploy`, `gcloud run deploy` — print the command and let the human run it, even when the task list ends in "deploy" and the tests are green.
- **Never edit `.env`.** It holds generated secrets and the connection string. Add a variable by asking, and document it in `.env.example`.
- **Never edit `rebase.resources.json`.** It is generated from `backend/resources.ts` — declare there, then `corabase resources --write`.
- **Never pass `--allow-destructive`** to anything pointed at a database that is not the local development one. It drops columns and tables.
- **Never read or write application rows as the database owner from code.** The schema is SQL here; owner-level data access (`rebase.sql()`, a Drizzle client) is not, because it skips row-level security, validation and hooks. Analytics have an SDK form — `aggregate()` with `countDistinct`, `mode`, `percentile`, `distinct`, groups by `lower(…)`, `day(…)` or `unnest(tags)`, and `fingerprint()` to know whether a table changed — and bulk writes are `createMany` / `updateMany`, one statement per batch. When those do not fit, `getSql(c)` in a function runs one statement as the caller, under the same policies as the API: read-only unless `{ write: true }`, the query text yours and every value in `params`.

## Core rules

1. **The database is the schema.** Change it with SQL — `corabase db url` gives `psql` the connection string — or with migration files, then restart `pnpm dev`: the server reads the tables at boot. Do not create `backend/schema/` to describe a table; a project with `backend/schema/index.ts` serves the tables declared there instead of reading the database, which is a different project (`README.md`, "Declaring your tables in code").
2. **A table is served only with row-level security enabled.** Until then the server skips it and logs why — deliberately, so a table is never exposed just by existing — and with RLS on but no policy it is served and returns no rows. The policy *is* the authorization model: write the rule that says whose row it is, using the `rebase` schema's SQL functions `uid()`, `roles()` and `jwt()`, never a policy that admits everyone just to make rows appear.
3. **Storage is not under row-level security.** `backend/storage.ts` exports `storageAuthorize`, the whole access model for files, and a production deployment with file storage enabled refuses to boot without one. Change the rule there to match your application; do not delete it.
4. **Use the SDK**: server-side that is `rebase.dataAsAdmin.<table>` for work done as the service identity, or `getDriver(c)` inside a function when the read should run as the caller. The server client has no plain `data` accessor — it is omitted precisely so that the choice of identity is written down.
5. **Guard every custom route**: routes in `backend/functions/` are mounted **without** an auth requirement — webhook receivers need that — so each one is public until you guard it. Import `requireAuth` / `requireAdmin` from `@corabase/server/functions` and pass them in the route's own middleware slot (`app.post("/", requireAuth, handler)`), not via `app.use()`, which only covers routes declared below it. Reading `getUser(c)` is not a guard: an anonymous caller gets `undefined` and the handler still runs. See `backend/functions/hello.ts` for all three tiers.
6. **In `backend/functions/`, always import from `@corabase/server/functions`** — never from `@corabase/server`. Both work today; the subpath is the portable one, and it also gives you the typed context accessors (`getUser`, `getDriver`, `requireDriver`) instead of casting `c.get("user")`. The package root is for a server entrypoint, not for route handlers.
7. **Never read `process.env` at the top of a function file.** A module-scope read that comes back undefined throws at import time, and the loader reports that as a *skipped function* — the route simply 404s with no error attached to it. Read configuration inside the handler with `requireEnv(c, "NAME")`, or build a client once with `lazyResource(env => new Client(env.KEY))`.
8. **Work that outlives the response goes in `waitUntil(c, promise)`**, not a floating promise. A floating promise is dropped when the process shuts down mid-deploy; `waitUntil` is what a graceful shutdown waits for.
9. **Call your own routes from the browser with the client's `functions.invoke`**, never `fetch` with a token taken from `client.auth.getSession()`. The session is a snapshot that every renewal replaces, about hourly, so a kept token is refused once it expires and the app looks signed out. `invoke` renews before sending and retries once on a 401. For a request that is not to a function, ask for the token each time with `await client.auth.getAccessToken()`.

## Backend runtime (`runtime: "managed"` on Corabase Cloud)

`corabase.json` declares the backend as `runtime: "managed"`: Corabase Cloud runs this bundle on its own image, and nothing about that image can be changed. Plan backend features against these limits, from [Managed backend runtime](https://corabase.dev/docs/deployment/managed-runtime/). Where that page marks something **not settled**, say so instead of guessing.

- **Node 22 on Debian slim, `linux`/`x64`; no native modules.** A native module (`sharp`, `canvas`, `bcrypt`, anything with a `.node` binary) makes `corabase cloud deploy` refuse the bundle. WebAssembly works, and so does `child_process` for a `linux`/`x64` binary an npm package ships inside its tarball. Install scripts never run, so a binary a package downloads in `postinstall` never arrives, and the image has no `ffmpeg`, Python or compiler. For work that needs one, call a hosted API, or ask the human about `runtime: "custom"`.
- **Private npm packages** install through the project's `.npmrc`, with every token written as `${NPM_TOKEN}` and set by the human with `corabase cloud env set NPM_TOKEN=… --secret`. A literal token in `.npmrc` fails the build.
- **Memory and disk belong to one instance, until the next deploy.** A module-level `new Map()` cache survives between requests on one instance, but is not shared between instances and is lost on every deploy and restart. `/tmp` is writable, with the same limits. Keep anything worth keeping in the database or in storage.
- **Requests:** a function times out after 30 seconds (`504 FUNCTION_TIMEOUT`). One that needs longer, such as an LLM call, declares it with `defineFunction(…, { timeoutMs: 150_000 })`, capped by `CORABASE_FUNCTIONS_MAX_TIMEOUT_MS` (5 minutes by default); `CORABASE_FUNCTIONS_TIMEOUT_MS` changes the default for every function (at most 10 minutes). A request body over 10 MiB gets a `413` (`CORABASE_MAX_BODY_SIZE`). Pass `getSignal(c)` to `fetch`. Put longer work in a job or in `waitUntil`.
- **Instances:** at least one always runs; nothing scales a backend to zero.
- **Outbound network:** HTTP and HTTPS (ports 80 and 443) to anywhere, plus 465, 587 and 993 for mail. Every other port is blocked, so a database or Redis outside Corabase Cloud cannot be reached. Outbound traffic comes from one fixed IP, shared by all projects and listed on that page, for third-party allowlists.
- **Configuration:** the human sets variables with `corabase cloud env set NAME=value` (`--secret` makes a value write-only). A change applies at the next deploy. Read variables inside the handler, with `requireEnv(c, "NAME")`.
- **Generated files** (audio, images, exports) go to storage: `rebase.storage.putObject({ file, key })`. A key under `public/` is served to anyone at `/api/storage/file/<key>`. Any other key needs a download token. The project needs `corabase cloud storage create` once, plus a `storageAuthorize` hook that allows the write.
