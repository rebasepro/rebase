# Supabase migration follow-ups

## Status, 2026-11-21

Built on `fix/triptelier-feedback`: item 3 (`defineRpc`, `POST /api/rpc/<name>`,
`rebase.rpc`), item 8 (static-app `redirects` and `cleanUrls`), item 10
(`corabase users import`, `POST /api/admin/users/import`), item 17
(`defineFunction(…, { timeoutMs })`), and the later feedback: `corabase apps add
admin`, `db push --prune-policies`, the admin's defaults (title, JSON summary,
`listFields`, `hidden`, computed fields, kanban hint), `KpiTile` links, and the
cloud CLI items (linked org, `env set --prompt`, domains and certificates,
platform-rebuild drift, member invites). Item 5 (rest) and item 2's `db push`
half are in rebasepro/rebase#88.

Still open, and why:

- **Item 2, the rest:** applying `backend/sql` at boot and at preview creation (the bundle has to carry the files).
- **C5:** release a runtime image with every framework release; until then a bundle using `defineRpc` or `timeoutMs` on an older runtime fails to boot or ignores the option.
- **C7, `cloud db import`:** a control-plane job.
- **Control plane:** invitations by email for people with no account (saas `sweep/2026-10-24` has the `invites` function), a certificate state on domain rows (the CLI does a TLS handshake meanwhile), an email when a rollout rebuilds an app, and static-app redirects and `cleanUrls` for a static app deployed on its own (the front door in `saas/backend/src/static/`).
- **`corabase migrate supabase`:** its pieces now exist; the command that runs them in order does not.

What is left from the feedback written during the Triptelier migration
(Supabase + Vercel → Corabase Cloud, 2026-11-18). The bugs found there are fixed
on branch `claude/migration-feedback-fixes-5af765`; this note covers the items
that are product decisions, live in the control plane (`saas/`), or could not be
reproduced. Each says what was found, what to build, and what to decide first.

## C1. `users delete` answers 500 on Corabase Cloud. Cause is in the control plane

**Found.** The 500 does not come from the tenant. The tenant's runtime log
(`corabase cloud logs --runtime --project triptelier --since 24h`) has a request
line for every call in that window, including the failing ones (`503
EMAIL_NOT_CONFIGURED`, a function's 500), with the error code. The three
`GET /api/admin/users` calls that `users delete` makes first (`resolveUid`) are
there at 11:03:58 and 11:04:03, answered by `uid: "service"`, which is the
Studio proxy's service key. The `DELETE` that follows each one is **not** there.
The user-deletion path itself (`admin-users-route.ts` → `deleteUser`) is
identical in 0.33.0 and 0.33.2 (`git diff v0.33.0 v0.33.2` touches none of it),
so the runtime/bundle skew is not the cause, and the hand-added
`agencies.owner_id → rebase.users(id) ON DELETE CASCADE` never ran.

The request goes CLI → `app.corabase.dev/api/functions/studio/:projectId/proxy/*`
(`saas/backend/functions/studio.ts`) → tenant. A local reproduction of that
proxy's forwarding (Hono + `@hono/node-server`, the same header stripping and
`fetch(…, { body: c.req.raw.body, duplex: "half" })`) forwards a body-less
`DELETE` correctly, so the forwarding itself is not it either. The 500 is
raised in the control plane before or around the forward: `authorizeStudio`,
the framework's function mount, or middleware in front of it.

**Next.** Read the control plane's log for 2026-11-18 ~11:04 UTC
(`kubectl -n rebase-saas logs -l app=rebase-saas-control-plane --since=…`,
which needed a `gcloud` re-auth from this session), for `unhandled request
error` on `/api/functions/studio/35e08cdc-…/proxy/api/admin/users/…`. Then add a
`DELETE` case to `saas/backend/functions/studio.test.ts`, which covers GET and
PATCH only. Nothing was changed in `saas/` from this branch.

## C5. A fresh project's first deploy warns about version skew

`corabase init` scaffolds the CLI's own release (0.33.2) while the managed
runtime image ships the framework it was built with (runtime 1.102.0 →
0.33.0). The warning (`frameworkAheadNotice` in `saas/backend/src/managed/intake.ts`)
is accurate. The fix is in the release process, not in `init`: release a
runtime image with every framework release (`pnpm release:runtime` after the
npm publish), so that "latest CLI" and "latest runtime" agree. Pinning `init`
to the runtime's framework would scaffold an older release than the CLI that
wrote it, which is worse. Decide: make the runtime release part of the stable
release checklist (`stable-release-gates-and-traps`), and until then soften the
notice to say "a newer runtime is on its way; nothing to do" when only the
patch differs.

## C7. `corabase cloud db import --from <url>`

`corabase cloud db query --file` (added on this branch) applies SQL with no local
client, but a data import needs `COPY`, which the simple query protocol over
the tunnel cannot stream from a file. Build `cloud db import` as a control-plane
job, not a CLI loop: the control plane already reaches the tenant database, so
it can run `pg_dump --data-only <source> | psql <tenant>` in a pod (the source
URL given once, never stored), and report rows per table. Decide: which source
schemas (default `public`, plus Supabase's `auth.users` mapped to
`rebase.users` with ids kept), and whether a running deployment is paused
during the import.

## Item 2. A home for SQL functions, triggers and CHECKs

`schema introspect` now writes the objects it cannot carry to
`backend/sql/introspected-left-behind.sql`, and `corabase cloud db query --file`
applies it. What is missing is the lifecycle: nothing applies `backend/sql/`
on `db push`, at boot, or when a preview database is made, and nothing checks
it was applied.

Proposal: `backend/sql/*.sql`, applied in file-name order after the tables, by
`db push`, by the provisioning boot (not by `CORABASE_PROVISION=false`
processes), and by preview creation; each file recorded by name and hash in
`rebase.sql_files`, re-applied when its hash changes, so files must be
idempotent (`CREATE OR REPLACE`, `DROP TRIGGER IF EXISTS … CREATE TRIGGER`).
`doctor` reports a file whose hash differs from the one applied. Atlas does not
inspect functions or triggers (see `undeclarable-constraints.ts`), so the
planner will not fight them. Decide: whether a file may contain DDL on a
declared table (refuse, as `rebase.sql()` does), and how a removed file is
undone (it is not; say so).

## Item 3. Public RPC

A Supabase client's `rpc('fn')` maps today to a custom function that calls the
SQL function through `getSql(c)` (shown in the new
[Migrating from Supabase](../../website/src/content/docs/docs/recipes/migrate-from-supabase.md)
guide). For an app with forty functions that is forty handlers. Proposal:
`defineRpc("get_public_proposal", { access: "public" | "authenticated", args: json.object(…) })`
in `backend/rpc/`, mounted at `POST /api/rpc/<name>`, validating `args`, and
calling the function as the request role (`getSql`, so RLS and `SECURITY
DEFINER` behave as in Supabase). Decide: whether `access: "public"` is allowed
without a rate limit (no: reuse `function-rate-limits`), and whether the SDK
gets `rebase.rpc(name, args)`.

## Item 5 (rest). `db push` and policies, and defaults that call `rebase.*`

Fixed on this branch: a foreign-key drop prompts, `uuid → text` is lossless.
Two remain:

- `ALTER COLUMN … TYPE` on a column a policy reads fails with "cannot alter
  type of a column used in a policy definition". The push should, inside its
  transaction, drop the policies that reference the column, alter it, and
  recreate them (their definitions are in the desired state, so the planner
  knows them). Atlas plans the ALTER only; the dependency has to be added by
  our wrapper (`atlas-apply-report.ts` runs the plan).
- A column default that calls `rebase.uid()` fails Atlas's validation database,
  which has no `rebase` schema. Introspection no longer writes one (an
  `auth.uid()` default is now `.onCreateUser()`), but a hand-written one still
  fails. Create the `rebase` helper functions in the dev database Atlas
  validates against, from the same SQL boot uses.

## Item 8. Redirects for static apps

`vercel.json` / Netlify `_redirects` are host- and query-conditional, which
the static mount cannot express. Proposal: a `redirects` array on a static app
entry in `corabase.json`,
`{ "from": "/old/:path*", "to": "/new/:path*", "status": 308, "host"?: "…", "query"?: { "k": "v" } }`,
compiled into the bundle manifest and applied by `serveSPA` before files, and
on Corabase Cloud at the edge. Decide the matching syntax (Vercel's `:param*` is
the most familiar) and whether `corabase migrate` converts `vercel.json`.

## Item 10 (rest). Bulk user import keeping ids

`corabase users create --no-invite` (this branch) covers one account. An import
needs ids kept, so foreign keys to the users table still match. Proposal:
`corabase users import users.csv|json` → `POST /api/admin/users/import` (admin
only), accepting `id`, `email`, `displayName`, `createdAt`, `emailVerified`,
never a password hash from another system unless its algorithm is declared,
and sending no email. `CreateUserData` needs an optional `id` across both
repositories.

**Update (2026-11-24):** bcrypt hashes are now imported when declared:
`passwordHashAlgorithm: "bcrypt"` on the request, `--password-hashes bcrypt`
on the CLI, which reads Supabase's `encrypted_password` column. The login
route upgrades each to scrypt at its first sign-in. Other formats (argon2,
Firebase's modified scrypt) are not taken yet.

## Item 13. `init --yes` writes agent files for every assistant

The rule files for every assistant are template content (one copy of the rules
per assistant, so a teammate on another tool gets them), and the block written
into an enclosing repository's `CLAUDE.md` / `AGENTS.md` is deliberate (an
assistant started at the repository root otherwise never sees the project's
rules; see `utils/root-pointer.ts`). This branch makes `init` say that the
root block is outside the project and that `CORABASE_ROOT_RULES=0` skips it.
Decide: whether `--yes` with no `--agent` should ship only `AGENTS.md` (the
cross-tool file) and leave the per-assistant files to `corabase skills install`.

## Item 17. The 30 s function timeout

Kept as the default: it bounds what a wedged handler holds. The 504 now names
`CORABASE_FUNCTIONS_TIMEOUT_MS`, and the migration guide says to raise it for an
edge function that calls an LLM (Supabase allows 150 s). Decide whether a
function file may declare its own timeout (`defineFunction(…, { timeoutMs })`),
which is what ported LLM functions want.

## Item 18. Dev port moved from 3082 to 3083

Not reproduced: one sighting, after a fast stop/start, when the old process may
still have held the port. `corabase dev` already prints the move
(`portMovedNotice`), and `corabase dev --port` pins it. No change.

## Item 19 (2026-11-20). A refused deploy was reported as exiting 0

Reported: `pnpm exec corabase cloud deploy --project <slug> --yes -m "…"` on CLI
0.33.2 printed the control plane's `FRAMEWORK_DOWNGRADE` refusal (a platform
upgrade had rebuilt the project on 0.34.2), deployed nothing, and exited 0.

**Not reproduced.** I installed `@corabase/cli@0.33.2` from npm and ran it with
`pnpm exec` against a local stand-in control plane that sends the real 400
envelope (`saas/backend/functions/deploy.ts`, `intakeCode: FRAMEWORK_DOWNGRADE`).
It exits 1, and with `--json` prints `{"error":{"code":"FRAMEWORK_DOWNGRADE",…}}`.
Every refusal in `cloud deploy` (intake, 402, 409, upload, timeout, failed build)
ends in `fail()` or `process.exit(1)`, on 0.33.2 and on main. The CLI also prints
a remedy line of its own under the server's hint (`Run \`corabase upgrade\` to move
this project's…`), and that line is missing from the reported output, so the
output had been cut. Most likely the exit status read was that of a pipe's last
command (`… | tail`). A test now sends the real envelope through the SDK
transport and pins exit 1 and the JSON code (`deploy-source.test.ts`). Nothing
else to do unless it is seen again with the command exactly as run.

## Item 20 (2026-11-20). Cloud tenants run without `rebase_admin`

The boot logged `admin requests keep running as the request role, because
"rebase_user_admin": Failed query: [redacted …]`. The cause: a tenant cluster is
created with only `rebase_user` pre-made (`postInitApplicationSQL` in
`saas/backend/src/k8s/orchestrator.ts`), and `app` has no CREATEROLE, so
`rebase_admin` cannot be created. The backend then writes the server-or-admin
policies `TO public`. They still check the admin role, so **admins see every
row**, and a test checks that. What is lost is the owner-index speedup for
signed-in users' owner-scoped reads. The log line now gives the reason and says
this in plain words (fixed in this repo).

**Next (saas).** Add `rebase_admin` and `rebase_user_admin`, with their grants
(see `docs/deployment/existing-database`), to `postInitApplicationSQL`. Run the
same statements once as superuser on the tenant clusters that already exist,
since `postInitApplicationSQL` only runs at initdb. Decide whether that runs as
a rollout step or a one-off.

## `corabase migrate supabase`

The pieces now exist separately: Supabase-aware `schema introspect` with the
left-behind report, `cloud db query --file`, `users create --no-invite`,
`MAGIC_LINK_URL` templates, the migration guide. A `corabase migrate supabase
--from <db-url>` would run them in order (introspect into a fresh project,
write `backend/sql/`, port edge functions with a codemod for `Deno.serve`,
`Deno.env.get` and `createClient(…service_role…)`, import data keeping user ids,
copy a bucket), stopping before anything writes to production. It depends on
items 2, 3 and C7 above.
