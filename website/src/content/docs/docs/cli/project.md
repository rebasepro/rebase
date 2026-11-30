---
title: A running app
sidebar_label: A running app
description: CLI commands that act on a running Corabase app through its API — rows, users, cron, logs, functions, files, the RLS simulator — on corabase dev, a server you name, or a Corabase Cloud project.
---

These commands talk to a running app over its own API, so row-level security, field access, hooks and storage policies decide what they may do, as they do for the SDK. They reach the local `corabase dev`, a server you name, or a Corabase Cloud project, with the same flags everywhere.

## Choosing the server and the credential

| Flag | Where requests go, and as whom |
|---|---|
| *(none)* | `CORABASE_BASE_URL` (shell, then `.env`), else the `corabase dev` this checkout is running; with the service key from `.env` |
| `--url <server>` | That server, with the service key from `.env` |
| `--project <slug>` | A Corabase Cloud project, through the console's Studio proxy: you sign in with `corabase cloud login`, and the control plane attaches the app's key on its side, so no key reaches your machine. Organization owners and admins, on a project whose Studio access is on (`corabase cloud settings set --studio on`) |
| `--cloud` | The Corabase Cloud project this directory is linked to |
| `--token <bearer>` | Send this bearer instead: an `rk_` key, or a user's access token. On a Cloud project it goes to the app's own address |
| `--session` | Send the person session `corabase auth login` stored for that server |
| `--anon` | Send nothing: what a visitor gets |

Nothing else is guessed: with no `CORABASE_BASE_URL` and no running `corabase dev`, a command refuses rather than send the service key to whatever listens on a port. The running `corabase dev` is the one whose process is alive, at the port its backend announced (`.rebase/dev.json`, else the backend's own `.rebase/state.json`); `.rebase-dev-url` is for your scripts, and a killed run leaves it behind, so no command reads it. Every command takes `--json` (and is JSON whenever stdout is not a terminal, as `corabase cloud` is) and `--yes`, which answers the confirmation that every destructive one asks; with no terminal it refuses with `confirmation_required` instead of prompting.

`corabase api-keys`, `corabase storage orphans|move` and `corabase schema reconcile` take the same flags.

## `corabase api`

Any route the app serves, with the project's credential — the long tail that has no command of its own: a materialized view's refresh, the RLS audit, `/api/meta/contract`, a route a plugin adds.

```bash
corabase api data/posts -f status=eq.published -f limit=5   # GET /api/data/posts?status=eq.published&limit=5
corabase api POST data/posts -F title=Hello -F published=true
corabase api /api/admin/rls-audit --project acme
corabase api PATCH data/posts/42 --input change.json --include
```

A path without a leading `/` is under `/api`. `-f key=value` is a string field and `-F` a typed one (`true`, `false`, `null`, numbers, JSON, `@file`); fields are the query string of a GET, HEAD or DELETE and a JSON body otherwise. Unlike `gh api`, a field alone never makes the request a POST: a write names its method or carries `--input`. The answer is printed as it came — JSON pretty-printed — and a non-2xx answer is printed and exits 1. An `Authorization` header is refused; the target flags choose the credential.

## `corabase data`

The rows of a table, through `/api/data`. Filters are the API's own (`?status=eq.published`), passed through as written: `--where status=eq.published`, `--where price=gte.10`, and a bare `--where status=draft` for equality.

```bash
corabase data query posts --where status=eq.published --order-by created_at:desc -n 10
corabase data query orders --all --format csv > orders.csv
corabase data get posts 42 --include author
corabase data count posts --where status=eq.draft
corabase data aggregate orders --select "count(),sum(total)" --group-by status
corabase data insert posts --data '{"title":"Hello"}'
corabase data update posts 42 --data '{"title":"Renamed"}'
corabase data delete posts --where status=eq.draft --yes
corabase data import posts --file seed.csv --upsert slug
corabase data history posts 42 && corabase data revert posts 42 <historyId>
corabase data watch posts --where status=eq.published
```

| Action | Notes |
|---|---|
| `query <table>` | `--where`, `--or`, `--order-by col[:desc]` (repeatable), `--limit`, `--offset`, `--fields a,b`, `--include`, `--search`, `--deleted include\|only`; `--all` walks every page; `--format table\|json\|ndjson\|csv` (csv and ndjson stream with `--all`) |
| `get <table> <id>` | One row, with `--fields` and `--include` |
| `count <table>` | The rows `--where` matches |
| `aggregate <table>` | `--select` and `--group-by`, the API's own |
| `insert <table>` | `--data <json>` or `--file <path\|->`; an array is several rows in one bulk write; `--upsert <column>` |
| `update <table> [<id>]` | One row, or every row `--where` matches after a count and a confirmation; `--if-match <etag>` |
| `delete <table> [<id>]` | Asks first; `--hard` on a soft-delete table |
| `import <table>` | `--file` (JSON array, NDJSON or CSV by extension, or `--format`), in batches (`--batch`); `--upsert`, `--ignore-duplicates`. What `query --format json` writes reads back |
| `history <table> <id>`, `revert <table> <id> <historyId>` | Tables with history on |
| `watch <table>` | The matching rows each time they change, over the realtime socket. Not through the Studio proxy: on a Cloud project pass `--token` or `--session` |

The service key is the `admin` role: row-level security still runs, as that role. Pass `--token`, `--session` or `--anon` to see the table as somebody else does.

## `corabase schema show`

The tables, or one table's columns, relations and row-level security — from `backend/schema` by default, or with `--remote` (or any target flag) as the running server describes them to this credential. A credential without `schema:read` sees no policies, and a table it cannot read is not listed.

```bash
corabase schema show
corabase schema show posts --remote --project acme
```

## `corabase users`

The accounts, through `/api/admin/users`, `/roles` and `/guests`. An account is named by its uid or its email (an exact match, never the first fuzzy hit).

```bash
corabase users list --search ada
corabase users create ada@example.com --role admin
corabase users import users.csv --dry-run
corabase users update bob@example.com --add-role editor
corabase users update bob@example.com --disable
corabase users reset-password bob@example.com
corabase users mfa-reset bob@example.com
corabase users roles
corabase users guests prune --older-than 30d --yes
```

`create` emails an invitation, or answers a temporary password once when no mail can be sent. `--no-invite` creates the account with no password and sends nothing, for an app that signs in by magic link, an email code or a provider (`POST /api/admin/users` with `invite: false`). Granting a role, `--disable`, `delete` and `mfa-reset` ask first. No caller may grant a role above its own, or act on an account that outranks it. `corabase auth reset-password` is the older spelling, and still falls back to the database when the server is not running.

### Importing accounts

`import` brings accounts over from another system and keeps their ids, so the rows that point at a user still point at the same one. It takes a CSV, a JSON array or NDJSON (`--format`, else the extension), with these columns:

| Column | |
|---|---|
| `id` | Kept as the account's id. Optional: without it the users table generates one. A uuid is the common case; letters, digits and `_ - . : \|` up to 128 characters also fit, though a `uuid` id column takes only uuids |
| `email` | Required |
| `display_name` / `displayName` | |
| `photo_url` / `photoUrl` | |
| `created_at` / `createdAt` | When the account was created there. Optional: now |
| `email_verified` / `emailVerified` | `true`/`t`/`1` or `false`/`f`/`0`. Optional: `false`, and the first magic link or reset the account follows confirms it |
| `roles` | `editor;viewer`, a quoted `"editor,viewer"`, or a Postgres array `{editor,viewer}` |
| `password_hash` / `encrypted_password` | The hash the other system stored. Read only with `--password-hashes bcrypt`; without the flag a file that has this column is refused before anything is sent |

No email is sent. With `--password-hashes bcrypt`, an account whose row has a hash signs in with the password it had, and its first sign-in replaces the hash with Corabase's own. Any other imported account signs in by magic link, an email code, a provider, or a password reset. A plain password is never imported. An account whose id or email is already taken is reported as skipped and left as it is, never updated, so a file can be run again. Each account is reported as created, skipped or failed with the reason; the command exits 1 when any failed. `--dry-run` checks every account and writes nothing. The CLI sends 100 accounts per request (`POST /api/admin/users/import`), on `corabase dev`, a server or a Corabase Cloud project alike.

From Supabase:

```bash
SUPABASE_DB_URL="postgresql://postgres:<password>@db.<project-ref>.supabase.co:5432/postgres"
psql "$SUPABASE_DB_URL" -c "\copy (select id, email, created_at, email_confirmed_at is not null as email_verified, encrypted_password from auth.users) to users.csv csv header"
corabase users import users.csv --password-hashes bcrypt --dry-run
corabase users import users.csv --password-hashes bcrypt --project my-app
```

`users.csv` then holds every account's password hash: delete it once the import is done.

## `corabase cron`

The app's scheduled jobs (`backend/crons/*`).

```bash
corabase cron list
corabase cron logs nightly-backup -n 5
corabase cron run cleanup-sessions --yes
corabase cron disable nightly-backup --yes
corabase cron reset nightly-backup          # the job's code decides again
```

`enable` and `disable` override the job's code on every process, across redeploys; `run` asks first, and `--async` answers once the run has started. On a Cloud project `corabase cron` needs no Studio access for reads: it asks the control plane for a short `cron:read` platform token, which any member with log access holds. `run`, `enable`, `disable` and `reset` ask for `cron:write`, which an organization owner or admin holds on a project with Studio on. `corabase cloud cron` is the older, read-only spelling.

## `corabase logs`

The server's request and application log — the buffer Studio's Logs view reads — once, or followed with `-f`.

```bash
corabase logs -n 50 --level warn
corabase logs -f --source auth --search "sign-in"
```

The buffer is one process's. With `--project` or `--cloud` this is `corabase cloud logs --runtime`: every replica's output, through the control plane.

## `corabase functions`

The app's own routes, one per file in `backend/functions/`.

```bash
corabase functions list
corabase functions invoke hello --anon
corabase functions invoke billing webhook -X POST --input event.json
```

`invoke` takes the fields, body and headers `corabase api` takes, and prints the answer as it came. Functions decide their own access, so the credential matters: `--anon` shows what a visitor gets.

## `corabase storage`

Stored files, through the storage policies. The stored side starts with a colon: `:avatars/me.png` in the default source, `media:avatars/me.png` in the source keyed `media`.

```bash
corabase storage ls :avatars
corabase storage cp ./me.png :avatars/me.png
corabase storage cp :avatars/me.png ./me.png
corabase storage url :avatars/me.png      # a signed link: whoever holds it reads the file until it expires
corabase storage stat :avatars/me.png
corabase storage rm :avatars/me.png --yes
```

`cp --public` uploads under the public prefix (a permanent, token-less URL), `--content-type` sets the type, and `--force` overwrites a local file on download. `orphans` and `move` are the whole-store maintenance half of the group.

## `corabase rls simulate`

What another identity would see, from the app's RLS simulator — the one Studio's "view as" uses: per table, the rows it reads against the rows you read, the tables its scopes shut it out of, and the columns it cannot read. Read-only.

```bash
corabase auth login --email you@example.com
corabase rls simulate --role anon
corabase rls simulate --user 3f0c9a7e-… --table posts
corabase rls simulate --key <api-key-id>
corabase rls options
```

The simulator answers an administrator's own session and never a key, so this sends the session `corabase auth login` stored. `corabase verify --live` checks the policies themselves, with no identity in mind.

## `corabase auth login`, `emails` and `keys`

Some routes answer a person and never a machine: the RLS simulator, personal keys, live schema apply. `corabase auth login` signs in to a running app — through the browser when the server offers device sign-in, else with `--email` and a password (`--code` for a second factor) — and keeps the session in `~/.rebase/sessions.json`, by server, never in the project. `auth whoami` says who the server takes you to be and the scopes you hold; `auth logout` ends the session there too.

```bash
corabase auth login --email you@example.com
corabase auth whoami --session
corabase auth emails --latest --links      # the dev mailbox: sign-in, reset and magic-link mail with no SMTP_HOST
corabase auth keys create --name ci --scopes data:read:posts --expires-in 30
corabase auth keys revoke <id> --yes
```

`auth emails` reads the development mailbox a server with no `SMTP_HOST` keeps instead of sending; `--clear` empties it. An empty mailbox is answered with the server that was asked (`The development mailbox at http://localhost:3082 (corabase dev) is empty.`, and `server` in the JSON), since an empty answer from another backend reads exactly like mail that was never sent. `auth keys` manages your own `rk_` keys, which act as you, narrowed to the scopes named; the server answers it only when the auth table sets `auth.personalKeys: true`. Service keys are `corabase api-keys`, which also gained `update <id>`.

## `corabase mcp`

Connect an AI client to a running app's own MCP endpoint (`/mcp`), where an
agent signs in as a person and is held to that person's row-level security:

```bash
corabase mcp connect                        # pick the clients from a list
corabase mcp connect --client claude-code   # or name them: claude-code, cursor, vscode, claude, chatgpt, all
corabase mcp connect --print                # print every way to connect, change nothing
corabase mcp url                            # the endpoint's URL
```

| Flag | Description |
|------|-------------|
| `--client <names>` | Skip the picker. Comma-separated, or `all` |
| `--name <name>` | The name to register the server under. Default: the project's name, with `-local` for a dev server |
| `--print` | Print the URL, the Claude Code command and the install links, and change nothing |
| `--url <server>` | The backend at this address. Default: `CORABASE_BASE_URL`, else the running `corabase dev` |
| `--cloud` | The Corabase Cloud project this directory is linked to |
| `--json` | Machine-readable output |

`corabase mcp url` takes `--url`, `--cloud` and `--json`. What each client does
with the URL is in [Connecting a client](/docs/ai/remote-mcp/#connecting-a-client).
This is not the developer MCP server in `.mcp.json`, which
`corabase skills install --mcp` sets up.

## Next steps

- [Endpoint index](/docs/backend/endpoints/) — every route these commands reach, and the scope each needs
- [REST API](/docs/backend/api/) — the filter, sort and paging syntax `corabase data` passes through
- [corabase cloud](/docs/cli/cloud/) — the project itself on Corabase Cloud: deploys, environment, backups, Studio access
- [CLI Reference](/docs/cli/) — every other command
