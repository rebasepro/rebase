---
title: Error codes
sidebar_label: Error codes
description: Every error code a Corabase backend can return, with its HTTP status, what it means and what to do about it — plus the response envelope, X-Request-ID and the details rules.
---

Every failure a Corabase backend returns uses one envelope and carries a stable
`code`. The code is the thing to branch on: the message is written for a person
and may be reworded, the status is shared by a dozen different problems, and the
code is neither.

## The envelope

```json
{
  "error": {
    "message": "Schema drift: table \"posts\" does not exist.",
    "code": "SCHEMA_DRIFT",
    "details": { "dbCode": "42P01" },
    "requestId": "6f1b2f3e-8a0c-4d1b-9c3e-2a5b7c9d1e0f"
  }
}
```

- **`message`** — human-readable. For a `4xx` it is the server's own message; for
  a `5xx` it is deliberately generic, because the underlying text can quote a
  host, a role or a column name.
- **`code`** — one of the values below. Stable across minor versions.
- **`details`** — optional, and never guaranteed. See the rules below.
- **`requestId`** — present whenever the request passed through the request-ID
  middleware, which is every route under `basePath`.

### `X-Request-ID`

Every request under `basePath` gets an ID: the caller's `X-Request-ID` header
when it is a UUID, otherwise a fresh one. It is echoed back on the
response as `X-Request-ID`, included in the error envelope as `requestId`, and
attached to the server's log line for that request.

That is the join key. Quote it in a bug report and an operator can find the one
log line that explains the failure, carrying the reason the client was never
shown.

Sending your own is how a trace survives a hop: a gateway or a job runner that
forwards the header gets one ID across every service that handled the request.
An invalid value is ignored rather than rejected — a malformed header from a
caller is not worth failing a request over — so do not assume the ID you sent is
the ID you got. Read the response header.

### What is in `details`

`details` is diagnostic, not contractual. Three rules govern it:

1. **Anything a route sets explicitly is always returned.** These are the
   caller's own mistakes described precisely: which filter field was unknown,
   which relation is not writable, which value did not fit its type.
2. **Database diagnostics are trimmed in production.** When the failure came
   from Postgres, `details.dbCode` — the SQLSTATE — is always present: it names
   the class of problem and reveals nothing about the data. `dbMessage`,
   `detail` and `hint` are added only when `NODE_ENV` is not `production`,
   because Postgres puts row contents in them. `23505` reports
   `Key (email)=(a@b.c) already exists.`, which answers "is this person
   registered?" for any address anyone cares to try.
3. **Never branch on `details`.** Branch on `code`. What is under `details` is
   whatever was useful to a person at that call site, and it changes.

## Reading a status

| Status | What it says about the request |
| --- | --- |
| `400` | Malformed, or asking for something that does not exist in the schema. Fix the request. |
| `401` | Not authenticated, or the credential expired. Sign in or refresh. |
| `403` | Authenticated, and not allowed. Retrying as the same identity will not help. |
| `404` | No such route, table or row — or a row that row-level security hides. |
| `409` | A conflict with existing state: a duplicate, or a concurrent write. |
| `413` `415` `422` | The body is too large, the wrong media type, or semantically rejected. |
| `429` | Rate limited. Back off; the message says for how long. |
| `500` | The server or its database is wrong, not the caller. Check the logs. |
| `501` | The route exists, and this deployment cannot serve it — a feature that is off or unconfigured. |
| `502` `503` `504` | A dependency was unreachable, unconfigured, or too slow. |

## Authentication and accounts

| Code | Status | Means | Do |
| --- | --- | --- | --- |
| `AAL2_REQUIRED` | 403 | The route needs a second factor and the session has only one. | Complete the MFA challenge, then retry. |
| `ALREADY_VERIFIED` | 400 | The address or factor is already verified. | Nothing — the desired state is already true. |
| `ACCOUNT_OUTRANKS_CALLER` | 403 | The account being edited, reset or deleted holds a role or scope the caller does not. `details.beyond` names them. | Have someone who holds them make the change. |
| `ANONYMOUS_AUTH_DISABLED` | 403 | Anonymous sign-in is off on this server. | Enable it, or sign in with a real identity. |
| `ANONYMOUS_NOT_ALLOWED` | 403 | A guest session tried to approve a device sign-in. A guest has no account to lend a device. | Sign in with an account, then approve it. |
| `API_KEY_SELF_MANAGEMENT_FORBIDDEN` | 403 | An API key tried to list, create, change or revoke API keys, its own kind or personal ones. | Manage keys as a person holding `keys:write`, or with the service key. |
| `AUTH_MIDDLEWARE_MISSING` | 500 | A guarded route ran with no Corabase auth middleware before it, so the caller's credential was never looked at. | Mount the app through the functions router rather than onto your own server directly. |
| `BOOTSTRAP_ANONYMOUS` | 403 | First-admin bootstrap was attempted by an anonymous caller. | Sign in first. |
| `BOOTSTRAP_COMPLETED` | 403 | The first admin already exists. | Have an existing admin grant the role. |
| `BOOTSTRAP_NOT_FIRST_USER` | 403 | Bootstrap is only for the very first user, and this is not it. | Have an existing admin grant the role. |
| `CAPTCHA_FAILED` | 400 | The provider rejected the CAPTCHA token. | Solve a fresh challenge. |
| `CAPTCHA_REQUIRED` | 400 | The route requires a CAPTCHA token and none was sent. | Include the token. |
| `CHALLENGE_EXHAUSTED` | 401 | Too many wrong codes against one MFA challenge. | Start a new challenge. |
| `CONFIRMATION_REQUIRED` | 400 | A destructive DDL operation (`DELETE /api/admin/db/tables/:table` or `DELETE …/columns/:column`) was called without `{ confirm: "<name>" }`. | Re-send with the exact target name in `confirm`, or pass `dryRun: true` to preview SQL. |
| `DDL_REJECTED` | 400, or 409 when the object already exists | PostgreSQL refused a statement `/api/admin/db/*` ran for you — a type, a default, a policy condition, a name already taken. The message is Postgres's own, and `details.dbCode` its SQLSTATE. | Change what the message names and send the request again; `dryRun: true` shows the SQL first. |
| `EXTENSION_NOT_FOUND` | 404 | Removing an extension that is not installed (`DELETE /api/admin/db/catalog/extensions/:name`). | List the installed extensions with `GET /api/admin/db/catalog/extensions`. |
| `NOT_INSTALLED` | 400 | `POST /api/admin/db/insights/queries/reset` on a database without the `pg_stat_statements` extension. | Install it from the Database view's Extensions, or with `CREATE EXTENSION pg_stat_statements`. |
| `NOT_PRELOADED` | 400 | `pg_stat_statements` is installed but the server did not load it, so its statistics cannot be reset. | Add it to `shared_preload_libraries` and restart Postgres. |
| `SESSION_NOT_FOUND` | 404 | No session of the database has that process id (`POST /api/admin/db/insights/activity/:pid/cancel` or `/terminate`). It may already have ended. | Read `GET /api/admin/db/insights/activity` again. |
| `SOURCE_NOT_FOUND` | 404 | `?source=` on a `/api/admin/db/insights` or `/api/admin/db/catalog` route names no SQL database this backend serves. | Pick one from `GET /api/admin/db/insights/sources`. |
| `TYPE_NOT_FOUND` | 404 | No enum type has that schema and name (`POST /api/admin/db/catalog/types/:schema/:name/values`). | List the types with `GET /api/admin/db/catalog/types`. |
| `UNAVAILABLE` | 400 | Query statistics were asked of the in-process development database, which does not collect them. | Run against a Postgres server of your own. |
| `DEVICE_LOGIN_DECIDED` | 409 | The device sign-in was already approved or denied. A sign-in is decided once. | Start a new one on the device. |
| `DEVICE_LOGIN_EXPIRED` | 410 | The device sign-in passed its ten minutes before it was decided. | Start a new one on the device. |
| `DEVICE_LOGIN_NOT_FOUND` | 404 | No device sign-in has that user code. The device's poll itself answers RFC 8628's lowercase codes instead: `authorization_pending`, `slow_down`, `access_denied`, `expired_token`, `invalid_grant`. | Check the code against the one the device shows. |
| `EMAIL_EXISTS` | 409 | An account with that address already exists — on registration, on an address change, and on following an address-change link when another account took the address while it waited. | Sign in, or start a password reset; for an address change, pick another address. |
| `EMAIL_NOT_CONFIGURED` | 503 | Magic links or OTP were requested and the server has no mail transport. | Configure SMTP, or use another sign-in method. |
| `EMAIL_NOT_VERIFIED` | 403 | An OAuth sign-in found an account with the same address, and the provider did not verify that address, so it is not linked. | Sign in with the existing method, then `POST /auth/link/<provider>`. |
| `CSRF_REFUSED` | 403 | CSRF protection is on (`csrf: { origin }`) and a request with no `Authorization` header came from an origin not on the list: a cookie-authenticated form post from another site, or a request with no body and no `Origin`. | Send it from an allowed origin, with a JSON body, or with an `Authorization` header. |
| `FACTOR_NOT_VERIFIED` | 400 | The MFA factor was enrolled but never confirmed. | Confirm the factor. |
| `ID_EXISTS` | 409 | An account already has the id an account import keeps (`POST /api/admin/users/import`). The import reports it as `skipped` and leaves the account as it is. | Nothing, when the account was imported before. Otherwise leave `id` out, or pick another. |
| `IDENTITY_ALREADY_LINKED` | 409 | That OAuth identity belongs to another account. | Sign in with it, or unlink it there first. |
| `IMPERSONATION_FORBIDDEN` | 403 | A request sent `x-rebase-impersonate` and its caller may not run a request as another user. Only a signed-in administrator's own session may, never an API key or the service key. | Send it with an administrator's session, or leave the header out. |
| `IMPERSONATION_INVALID` | 400 | `x-rebase-impersonate` was sent empty. | Send the uid of the user to act as, or leave the header out. |
| `IMPERSONATION_TARGET_NOT_FOUND` | 404 | `x-rebase-impersonate` names no active user: no account has that uid, or it is disabled. | Check the uid. |
| `IMPERSONATION_UNAVAILABLE` | 501 | This backend's auth cannot run a request as another user, because its `AuthAdapter` has no `resolveUser`. | Implement `resolveUser` in the adapter, or leave the header out. |
| `IMPERSONATION_UNSUPPORTED` | 400 | `x-rebase-impersonate` was sent to a route that cannot run as another user. Only the data API and custom functions honour it, and the realtime socket honours `impersonate` on `AUTHENTICATE`. | Send the request without the header. |
| `SIMULATION_FORBIDDEN` | 403 | A request sent an `x-rebase-simulate-*` header (the RLS simulator), or asked `/api/admin/rls-simulator`, and its caller may not simulate access. Only a signed-in administrator's own session may, never an API key or the service key. | Send it with an administrator's session, or leave the headers out. |
| `SIMULATION_INVALID` | 400 | The simulation was malformed: a header sent empty, `x-rebase-simulate-api-key-id` combined with a role or user id, or simulation combined with `x-rebase-impersonate`. | Name one role (optionally with a uid), one user id, or one API key id. |
| `SIMULATION_READ_ONLY` | 403 | A write, delete, `_batch`, history revert, or a custom function called by any verb but `GET`/`HEAD`/`OPTIONS`, carried an `x-rebase-simulate-*` header. Simulated access is read-only: the write would run as the simulated identity, not as the administrator. Reads, including `POST …/query` and `…/count`, still run. | Stop simulating to make changes. |
| `SIMULATION_TARGET_NOT_FOUND` | 404 | The simulation names no active user (a user id sent without a role) or no live API key. | Check the id, or send a role with the uid to simulate a uid that has no account. |
| `SIMULATION_UNAVAILABLE` | 501 | This backend cannot simulate access: its `AuthAdapter` has no `resolveUser` to confirm an administrator, or a key was named on a backend with no API keys. | Implement `resolveUser`, or leave the headers out. |
| `SIMULATION_UNSUPPORTED` | 400 | An `x-rebase-simulate-*` header was sent to a route that cannot run with simulated access. Only the data API and custom functions honour them. | Send the request without the headers. |
| `GUEST_REFERENCED` | 409 | A guest could not be deleted because a row of the project's own requires it, through a foreign key with `ON DELETE RESTRICT` or `NO ACTION`. `DELETE /api/admin/guests` reports it per guest in `skipped` and carries on. | Delete the row, or leave the guest. |
| `INVALID_ACCOUNT` | 400 | The account is in a state this operation cannot act on. | See the message. |
| `INVALID_CHALLENGE` | 400 | The MFA challenge is unknown or expired. | Start a new one. |
| `INVALID_CODE` | 400 / 401 | The OTP or MFA code is wrong: 400 from the email-code sign-in (`/auth/otp/verify`), 401 from an MFA enrolment or challenge. | Retry with the current code. |
| `INVALID_CREDENTIALS` | 401 | Wrong email or password — deliberately not saying which. | Retry, or reset the password. |
| `INVALID_PLATFORM_TOKEN` | 401 | An `rpt_` platform token was refused: a bad signature, the wrong audience, expired, or a lifetime over the ceiling. The message says which. | Have the platform mint a fresh one — on Corabase Cloud, run the command again. |
| `INVALID_SCOPES` | 400 | A key was asked for something that is not a scope: malformed, unknown, or with a target the scope does not take. `details.problems` says which and why; `details.validScopes` lists the scopes a key may hold. It leaves out `keys:read` and `keys:write`, which no key can hold. | Use a name from the list. See [Roles and scopes](/docs/backend/roles-and-scopes/). |
| `INVALID_TOKEN` | 400 / 401 | A verification, reset, magic-link or address-change token is malformed, unknown, spent or expired (400). An OAuth provider credential or a refresh token that does not verify is a 401. | Request a fresh link, or sign in again. |
| `INVALID_USER_CODE` | 400 | What was sent as a device sign-in code is not one: eight letters, like `BCDF-GHJK`. | Copy the code the device shows. |
| `INVALID_PASSWORD_HASH` | 400 | An imported account's `passwordHash` is not a hash of the format the request's `passwordHashAlgorithm` names: for `bcrypt`, `$2a$`, `$2b$` or `$2y$`, a cost from 04 to 31, then 53 characters. A plain password in that column is the usual cause. | Export the column the other system stores the hash in (Supabase: `auth.users.encrypted_password`), or leave it out and the account signs in by magic link or a reset. |
| `INVALID_ID` | 400 | An imported account's `id` is not one an account may keep: empty, over 128 characters, a character outside letters, digits and `_ - . : \|`, a reserved id (`service`, `anonymous`), or a value the users table's id column cannot hold (not a uuid on a `uuid` column). | Fix the id, or leave it out and let the table generate one. |
| `INVALID_ROLE` | 400 | A role name being written is not a string, is empty, or contains `,` `{` `}` `"` `\` or a control character. Those characters would be read back as other roles: a role travels in a Postgres `text[]` and in the comma-joined list RLS policies split, so `"support,admin"` would come back as `admin`. `details.problems` names each one. | Rename the role. Any other name is accepted. |
| `KEY_MANAGEMENT_SCOPE` | 400 | A key was asked for `keys:read` or `keys:write`. No key may manage keys. `details.scopes` names them. | Leave them out. |
| `KEY_OUTRANKS_CALLER` | 403 | A holder of `keys:write` tried to change or revoke a service key that holds a role or scope they do not. Only an admin manages any key. `details.roles` and `details.scopes` name what the key holds beyond the caller. | Have an admin, or someone who holds them, change the key. |
| `LAST_ADMIN` | 403 | The change would leave the project with no admin. | Promote someone else first. |
| `MFA_REQUIRED` | 401 | The password was right and the account has a verified second factor, so sign-in is only half done. `details` carries a short-lived token scoped to the MFA challenge — it is not a session. | Open a challenge and answer it; the challenge response issues the session. |
| `NO_SESSION` | 401 | No session cookie or refresh token was presented. Normal on a first page load. | Sign in. |
| `NOT_ANONYMOUS` | 400 | An upgrade-from-anonymous route was called by a real account, or `DELETE /api/admin/guests/:uid` named one. | Nothing to upgrade. To delete an account, use `DELETE /api/admin/users/:uid`. |
| `OAUTH_ERROR` | 401 | The OAuth provider refused, or returned an error. | Retry the flow; the message carries the provider's reason. |
| `PERSONAL_KEYS_DISABLED` | 403 | Personal API keys are off on this backend. | Set `personalKeys: true` in the auth table's `auth` options (`defineAuthTable`). |
| `PERSONAL_KEY_NEEDS_ACCOUNT` | 403 | The service key or a guest session tried to use the personal-key routes. Neither has an account for a key to act as. | Sign in to an account, or create a service key under `/api/admin/api-keys`. |
| `PLATFORM_TOKENS_OFF` | 401 | An `rpt_` platform token reached a server that does not accept them: `CORABASE_PLATFORM_TOKEN_KEY` and `CORABASE_PLATFORM_TOKEN_AUDIENCE` are not set. | The platform hosting the app sets both when it deploys; redeploy, or sign in to the app another way. |
| `RATE_LIMITED` | 429 | Too many attempts from this caller. | Back off; the message says for how long. |
| `REDIRECT_URI_NOT_ALLOWED` | 400 | The redirect target is not on the allow-list. | Add it to the provider configuration. |
| `REGISTRATION_DISABLED` | 403 | Self-service sign-up is off. | Have an admin create the account. |
| `ROLE_EXCEEDS_CALLER` | 403 | The roles being granted hold a scope, or `admin`, that the caller does not. `details.beyond` names them. | Have someone who holds them grant the role. |
| `ROLE_EXCEEDS_CREATOR` | 403 | A service key was given an RLS role its creator does not hold. Only an admin may give any role. `details.roles` names them. | Drop the role, or have an admin create the key. |
| `ROLE_EXISTS` | 409 | That role name is taken. | Pick another name. |
| `ROLE_LOOKUP_FAILED` | 503 | The caller's roles could not be read — on an admin route, or on a data request on a backend with `config.auth`. Fails closed rather than trusting the roles in the token. A token whose uid names no account, including a uid the users table cannot hold, is a 401, not this. A database that cannot be reached is `DATABASE_UNAVAILABLE`, not this. | Retry; check the database. |
| `SCOPE_EXCEEDS_CREATOR` | 403 | A key was asked for a scope its creator does not hold. A key never holds more than the account that makes it. `details.scopes` names them. | Drop them, or have someone who holds them create the key. |
| `SCOPE_MISSING` | 403 | The credential does not hold the scope this route, table, storage source or function needs. `details.requiredScope` names it, target included. | For a person, a role that declares the scope. For a key, a key that holds it. See [Roles and scopes](/docs/backend/roles-and-scopes/). |
| `SCOPE_NOT_DECLARED` | 500 | A route guarded with `requireScope` names an app scope this backend does not declare, so nobody holds it, an administrator neither. A name that is not a scope at all, or a misspelt built-in one such as `data:raed`, never gets this far: `requireScope` throws where the route is registered. | Declare the scope under `auth.scopes` on the auth table, or correct the name. See [Roles and scopes](/docs/backend/roles-and-scopes/). |
| `SELF_DELETE` | 400 | An admin tried to delete their own account. | Have another admin do it. |
| `SESSION_REVOKED` | 401 | The session was signed out elsewhere, or every session was revoked, or the account was deleted. Every door that takes a session answers it to such an access token: the data API, storage, custom functions and the admin routes. The realtime socket refuses its `AUTHENTICATE` with an `AUTH_ERROR` frame carrying the same code. The SDK refreshes, the refresh is refused, and it signs out. | Sign in again. |
| `ACCOUNT_DISABLED` | 401/403 | An administrator switched the account off: sign-in (403), refresh and every token it holds (401) are refused, at every door that takes a session. The realtime socket refuses its `AUTHENTICATE` with an `AUTH_ERROR` frame carrying the same code. | Ask an administrator. |
| `EMAIL_NOT_CONFIRMED` | 403 | `requireEmailVerification` is on and the address is not verified yet. Answered only for a correct password; a new link is mailed. | Follow the link in the mail. |
| `PROOF_REQUIRED` | 409 | `POST /auth/verify-email`: the account holds a password or identity nobody proved, and the request proves neither. The token is not spent. | Send `password` to keep it, or `removeUnproven: true` to verify without it. |
| `UNDELIVERABLE_ADDRESS` | 400 / 409 | A verification mail was asked for an address mail cannot reach — a guest's, or X's placeholder (400) — or an account asked to move onto such an address (409, `POST /auth/change-email`). | Set a real address first. |
| `EMAIL_UNCHANGED` | 400 | `POST /auth/change-email` named the account's current address. | Nothing to change. |
| `ANONYMOUS_USER` | 403 | A guest asked to change its email address; a guest has none of its own. | Make it an account first (`POST /auth/anonymous/link`). |
| `MFA_NOT_ENROLLED` | 400 | Recovery codes were asked for an account with no verified second factor. | Enrol a factor first. |
| `HOOK_REJECTED` | 400 | A `beforeUserCreate`, `beforeLogin`, `beforeUserDelete` or `beforeEmailChange` hook threw. The message is the hook's; a hook that chose a 4xx status answers with it. | See the message. |
| `INVALID_JSON` | 400 | The request body is not JSON. | Send a JSON body. |
| `SELF_DISABLE` | 400 | An administrator tried to disable their own account. | Ask another administrator. |
| `NOT_SUPPORTED` | 501 | This backend's auth repository cannot do what was asked (disable accounts, change an address). | Restart the server so the column is added, or use a repository that supports it. |
| `UNKNOWN_SCOPE_TARGET` | 400 | A scope's target names a table, storage source or function this backend does not serve. `details` lists the ones it does. | Fix the target. |
| `UNVERIFIED_IDENTITIES` | 409 | A magic link, email code or password reset proved an unverified account's address, and the account carries a sign-in identity whose provider never verified that address. The auth repository cannot remove it (it has no `unlinkUserIdentity`), so the proof is refused rather than leave that way in on a verified account. | Implement `unlinkUserIdentity` in the custom auth repository, or have an admin review the account. |
| `SETUP_REQUIRED` | 403 | The project has no admin yet, so this route is not available. | Complete first-admin setup. |
| `TOKEN_ALREADY_USED` | 401 | A one-time token was replayed, or a refresh token that was rotated away more than `refreshTokenReuseIntervalSeconds` ago. | Request a fresh one, or sign in again. |
| `TOKEN_EXPIRED` | 401 | The token is past its lifetime. | Request a fresh one. |
| `TOO_MANY_USERS` | 400 | One `POST /api/admin/users/import` carried more than 100 accounts. `details.max` says the limit. | Send them in requests of 100; `corabase users import` does. |
| `USER_NOT_FOUND` | 404 | No account with that id. | Check the id. |
| `WEAK_PASSWORD` | 400 | The password does not meet the [password policy](/docs/backend/auth-endpoints/#password-policy) (by default 8+ characters with an upper-case letter, a lower-case letter and a digit) — on sign-up, a reset or change, and an administrator's chosen password: `POST /api/admin/users`, a create on the auth table through the data API, `PUT /api/admin/users/:id` or `POST /api/admin/users/:id/reset-password`. | Choose a stronger one. An administrator importing accounts may send `skipPasswordPolicy: true` on a create. |

## Data, queries and writes

| Code | Status | Means | Do |
| --- | --- | --- | --- |
| `AGGREGATE_MASKED_BY_AFTER_READ` | 400 | An aggregate other than `count()` without `groupBy` on a table an `afterRead` hook rewrites (global, table or a column's `.transform()`). An aggregate reads the stored values and never runs the hook, so a sum, minimum, maximum, field count or group would read what the hook hides. | Use `count()` without `groupBy`, or read the rows, which pass through the hook. |
| `AGGREGATE_NOT_SUPPORTED` | 501 | This driver cannot compute the requested aggregate. | Use a driver that can, or compute it in the client. |
| `BRANCHING_UNSUPPORTED` | — | A database branch was requested over the Studio websocket on the managed development database (PGlite), where a branch *is* the parent and nothing would be isolated. The refusal is the same one `corabase db branch` prints. | Point `DATABASE_URL` at a Postgres of your own (`corabase dev --docker` starts one) and branch there. |
| `BATCH_TOO_LARGE` | 400 | `POST /api/data/_batch` carries more operations than the per-batch limit (1000 by default). One batch is one transaction and holds its locks for the whole of it. | Send it in chunks; the message names the limit and your count. |
| `BATCH_UNSUPPORTED` | 400 | This backend's driver cannot write across tables atomically, and a loop of single writes would be neither atomic nor one round trip. | Send the writes as separate requests, or as per-table `/bulk` calls. |
| `BULK_TOO_LARGE` | 400 | The bulk body exceeds the configured item limit. | Split the request. |
| `BULK_UNSUPPORTED` | 400 | This table or driver does not support bulk writes. | Write the rows one at a time. |
| `CALLBACK_REJECTED` | 400 / 403 | A table hook refused the write. A `throw` from `beforeSave`/`beforeDelete`/`after*` is a 400 carrying the author's own message; a `beforeDelete` that returns `false` is a 403. `details.stage` names which hook, `details.path` the table. | Read the message — it was written by this project, not by Corabase. |
| `CALLBACK_RECURSION` | 500 | Writes started by hooks nested more than 16 deep: a hook's `context.data` write runs that table's hooks again, and nothing in the chain stops it — usually an `afterSave` that updates its own row unconditionally. The whole write was rolled back. The message names the hook and the table; `details.chain` lists each hook → write step. | Make the hook's write conditional: act on `status === "new"` only, or skip it when `values` already hold what it would write. |
| `COMPOSITE_KEY_ADDRESS` | 400 | The table has a composite key, and the address in the URL names a different number of its parts. | Address the row as `<part1>:::<part2>`, each part URL-encoded, in the key's order; `details.primaryKey` lists the columns. |
| `TABLE_READ_ONLY` | 405 | A write reached a view (`defineView`). A view is read-only. Was `COLLECTION_READ_ONLY`. | Write to the tables the view reads. See [Views](/docs/collections/views/). |
| `TABLE_WITHHELD` | 503 | The table is declared, but the database does not protect it: row-level security is off, none of the policies it declares is present, or a restrictive policy it declares is missing. (A missing permissive policy is served, with a boot warning naming it.) This happens when the server does not provision its tables (`CORABASE_PROVISION=false`, `provisionSchema: false`, `provision.tables: false`, `CORABASE_MIGRATE_ON_BOOT=none`), and the server withholds the table rather than serve every row to every caller. A many-to-many junction is held to the same rule: when it fails, the tables whose relations use it are withheld and the message names the junction; so is a table whose `via` passes through a withheld table, naming the `via`. A relation read or filter that steps through a withheld table answers this code too. The other tables are served. The boot log names the statements that protect it. | Apply the statements the boot log names (`corabase db push` does), then restart. Or, when the app enforces access to that table itself, declare `rlsRequired: false` on it (or `database({ rls: { required: false } })`) and restart. |
| `SQL_NOT_ALLOWED` | 400 | SQL run as the caller (`getSql(c)`, `withAuth(user).sql`) was not one plain `SELECT`, `WITH`, `VALUES`, `TABLE`, `INSERT`, `UPDATE`, `DELETE` or `MERGE` statement, or it called `set_config` or named `pg_settings`. The caller's identity lives in session settings, so a statement that could change them is refused. | Keep the query text your own, one statement, with every value in `params`. See [Custom functions](/docs/backend/custom-functions/#3-getsqlc--sql-as-the-caller). |
| `CURSOR_WITH_OFFSET` | 400 | `?after=` was combined with `?offset=` or `?page=`. A cursor already says where the page starts, so an offset on top of it silently skips that many rows past the cursor — a gap the caller cannot see in the response. | Use one or the other. |
| `DISTINCT_NOT_APPLICABLE` | 400 | `?distinct=true` was combined with a search or vector query. Both attach a per-row score, so no two rows are ever equal and `DISTINCT` would collapse nothing — it would look like it worked and change nothing. | Drop one of the two. |
| `DISTINCT_ORDER_BY_NOT_SELECTED` | 400 | A `distinct` read is ordered by a column it does not return. A `SELECT DISTINCT` can only be ordered by columns in its select list, or the rows it collapses have no defined order. `details.fields` names them. | Add those fields to `?fields=`, or drop them from `?orderBy=`. |
| `DATABASE_UNAVAILABLE` | 503 | The database could not be reached: the connection was refused or dropped, the host did not resolve, the server is shutting down or starting, or the database is closed to new connections (`ALLOW_CONNECTIONS false`, which a `corabase db branch create --force` stopped part-way leaves on its source; the server log names the database, and `corabase db branch list` opens it again). Every door answers it, sign-in, the admin routes and the realtime socket (an `ERROR` frame) included. Sent with `Retry-After: 5`. | Retry; the SDK does. Check that the database is running and reachable from the server. |
| `DB_CONNECTIONS_EXHAUSTED` | 503 | The database server refused a new connection because it has none left (`53300` too many clients, `53400` a role's or database's connection limit). Every server instance shares the server's `max_connections`, so this is what several instances with large pools and no pooler run into. Load, not a fault; sent with `Retry-After: 2`. The server logs the remedy once a minute. | Retry; the SDK does. Lower `DB_POOL_MAX` (or cap it with `CORABASE_DB_POOL_MAX`) across instances, put a pooler in front of the database (`DATABASE_POOLED`), or raise `max_connections`. |
| `DB_CONNECT_TIMEOUT` | 503 | Opening a new database connection took longer than `DB_POOL_CONNECT_TIMEOUT`: the database is slow to accept connections, or far away. Sent with `Retry-After`. | Retry; the SDK does. Check the database's load and the network to it. |
| `DB_PERMISSION_DENIED` | 500 | Postgres refused the statement (`42501`): either a row-level-security policy denying this role, or a missing `GRANT`. | See [Troubleshooting](/docs/troubleshooting/). |
| `DB_POOL_EXHAUSTED` | 503 | Every pooled database connection stayed busy for `DB_POOL_CONNECT_TIMEOUT`, so this request never reached the database. Load, not a fault; sent with `Retry-After`. The server logs the remedy once a minute. | Retry; the SDK does. Raise `DB_POOL_MAX`, or find the slow queries or long transactions holding connections. |
| `FIELD_NOT_READABLE` | 400 | A filter, `orderBy`, `fields`, aggregate `select` or `groupBy` names a field this caller's roles cannot read (`access.read`), a nested path or an aggregate sort names a relation they cannot read — or a field operation (`$inc`, `$push`, …) targets one, where a refused bound would reveal the stored value. A field no response can carry has to be one no query can interrogate, or the value is readable one predicate at a time. A filter through a relation (`author.salary`) and an aggregate sort over a relation's field (`max(staff.salary)`) are judged by the target's rule. `details.violations` names each field. The driver applies the same rule to a read made in process on a caller's behalf (`context.data` under the caller's scope), and to a vector search, include or uniqueness probe. A `.private()` column answers as if it did not exist: a filter, `orderBy`, `fields`, `include`, aggregate `select` or `groupBy`, or `vector_search` naming one gets exactly the answer a misspelt name gets (`UNKNOWN_FILTER_FIELD`, `UNKNOWN_ORDER_BY_FIELD`, `UNKNOWN_FIELD`, `UNKNOWN_RELATION`, `UNKNOWN_AGGREGATE_FIELD` or `UNKNOWN_VECTOR_PROPERTY`), and no unknown-field answer lists one. | Drop the field from the query, or acquire the role. See [Field access](/docs/collections/field-access/). |
| `FIELD_NOT_WRITABLE` | 400 / 403 | The body sets a field this caller's roles cannot write (`access.write`). Refused rather than dropped: a write that discards a field would report success for an edit that did not happen. The same code refuses a write through a parent that sets a relation the caller may not write, and an update that sets a `softDelete` field to a value — only a delete stamps it. The realtime socket answers 403 with this code for a write through a nested path whose parent table, relation or target table is not served there, rather than pass it to the driver unjudged. `details.violations` names each field. | Remove the field, or acquire the role. A field nobody may write answers `VALIDATION_EXCLUDED_FIELDS` instead. |
| `FILTERED_USER_WRITE` | 400 | A filtered update or delete was sent to the auth table over HTTP, whose writes are checked user by user before they run. | Read the users, then `updateMany`/`deleteMany` them by id. |
| `FILTER_REQUIRED` | 400 | A filtered write (an update or delete by `where`/`logical`, from the SDK or the bulk routes) carries no condition, so it would address every row. Refused before anything runs. | Add a condition. To change every row on purpose, say so with one that every row meets. |
| `HISTORY_UNAVAILABLE` | 503 | A write to a table with `history: true` was refused because its history entry could not be recorded: the database has no `rebase.entity_history` table, or, for `openRebase` and `corabase console`, no `rebase.record_history` function. No backend with history has booted on this database. Nothing ran, hooks included, and reads are unaffected. Thrown by `openRebase`, and answered by a backend created with `provision: false`. | Boot the backend once with history on and `provision: true` (`corabase dev` does), then retry. |
| `HISTORY_UNSERVABLE` | 501 | The table's data driver cannot run the read rules and `afterRead` hooks over stored rows (`DataDriver.serveStoredRows`), and history is never served unmasked. The bundled Postgres driver can. | Implement `serveStoredRows` in the custom driver. See [History](/docs/backend/history/). |
| `IDEMPOTENCY_KEY_IN_PROGRESS` | 409 | An earlier request with the same `Idempotency-Key` is still running. | Retry once it finishes. |
| `IDEMPOTENCY_KEY_REUSED` | 422 | The same `Idempotency-Key` arrived on a different request: another method, path, query string or body. | Use a new key, or send the original request. |
| `INVALID_AGGREGATE_FUNCTION` | 400 | `?select=` named a function that is not an aggregate (`count`, `sum`, `avg`, `min`, `max`, `countDistinct`, `mode`, `percentile`, `distinct`, `fingerprint`). | Use one of those; the message lists them. |
| `INVALID_AGGREGATE_GROUP` | 400 | A `groupBy` transform is unknown, or does not apply to its column: `year`/`month`/`day` of a column that is not a date, `unnest` of one that is not an array. | Use `lower`, `upper`, `year`, `month`, `day` or `unnest`, on a column of the right type. |
| `INVALID_AGGREGATE_SELECT` | 400 | An `?select=` entry is not `fn(field)`; a function other than `count()` or `fingerprint()` was given no field; `percentile` has no fraction from 0 to 1; or `fingerprint()` was asked of a plain view, which stores no rows. | Write `sum(total)`, `count()`, `percentile(price,0.95)`. |
| `INVALID_AGGREGATE_WINDOW` | 400 | `offset`, `page` or `orderBy` on an aggregate without `groupBy`, or a cursor on any aggregate. An ungrouped aggregate is one row, and a group is not a row a cursor can continue after. | Add `groupBy`, or drop them; page groups with `offset` or `page`. See [Aggregates](/docs/sdk/aggregates-and-search/#aggregates). |
| `INVALID_BATCH_BODY` | 400 | A `/_batch` operation is missing `op`, `table`, `values` or `id`, names a table this backend does not serve, or reuses a `ref` name. | See the message; it names the operation by index. |
| `INVALID_BATCH_REF` | 400 | A `{ "$ref": "<name>.<field>" }` names no earlier operation, points forward, or asks for a field the referenced row does not have. Only backward references resolve. | Name the operation with `ref` *before* referencing it. |
| `INVALID_BULK_BODY` | 400 | The bulk body is not the expected shape. | Send the array the route takes: `{ "rows": [...] }` to `POST /bulk`, `{ "updates": [{ "id", "data" }] }` to `PATCH /bulk`, `{ "ids": [...] }` to `POST /bulk/delete`. |
| `INVALID_CONFLICT_RULE` | 400 | An upsert's conflict rule (keep duplicates, or replace only on a `where`) was sent without `upsert: true`, or both rules were sent together. | Send `upsert: true`, and one of the two. |
| `INVALID_CONFLICT_TARGET` | 400 | An upsert's `on_conflict` / `onConflict` names columns carrying no uniqueness guarantee, names them without `upsert: true`, or is sent on a nested create, where a matched row would move under the new parent. Postgres would otherwise answer 42P10 from inside a transaction that has already done work. Also any upsert on the auth table, where a create and an update follow different rules. | Declare `.unique()` on the column or a `unique` index; the message lists the targets that do exist. On the users table, send a `POST` to create and a `PATCH` to update. |
| `INVALID_COUNT` | 400 | `?count=` is not `exact` or `none`. Refused rather than read as the default: a mistyped `?count=nnone` would pay for the count it was written to skip. | Send `exact` (the default) or `none`. See [Skipping the count](/docs/backend/api/#skipping-the-count). |
| `INVALID_CURSOR` | 400 | The `after` cursor cannot be read, or names a row id that does not fit the table's key columns: it was truncated, re-encoded or built by hand. A readable cursor sent with an `orderBy` other than the one it was issued under is `CURSOR_ORDER_MISMATCH`, also a 400. | Pass back `meta.nextCursor` from the previous page unchanged, with the same `orderBy` or none. See [Pagination](/docs/sdk/pagination/). |
| `INVALID_DELETED_PARAM` | 400 | `?deleted=` is neither `include` nor `only`. Refused rather than ignored: a mistyped `?deleted=true` that quietly hid every deleted row would look like it worked and answer the opposite question. | Send `include` (live and deleted) or `only` (deleted alone). Omit it for live rows only. |
| `INVALID_DISTINCT` | 400 | `?distinct=` is not `true` or `false`. | Send one of those; `1` and `0` are accepted too. |
| `INVALID_FIELD_OPERATION` | 400 | A `$inc` / `$push` / `$pull` / `$merge` was used on a column type it is not defined on, with an operand of the wrong shape, with two operators on one field, misspelled, or on a create — where there is no stored value to operate on. | See [Writing over REST](/docs/backend/writes/#field-operations); the message names the field. |
| `INVALID_FILTERED_WRITE` | 400 | A filtered write addressed a path through a relation (`posts/1/comments`) or no table at all. | Write to the related table with a filter on its link. |
| `INVALID_FILTER_FIELD` | 400 | The filter names a column this table does not have. | Check the spelling against the table. |
| `INVALID_FILTER_OPERATOR` | 400 | The operator is not one this column type supports — for example `like` on a number or a date. | See [Querying data](/docs/sdk/querying/). |
| `INVALID_FILTER_VALUE` | 400 | A filter value cannot be read as the type of the column it was compared against: `?id=eq.abc` on an integer key, a label that is not in the enum, a timestamp that is not one, a number past the type's range. `details.dbCode` carries the SQLSTATE. Also a condition with no value at all, such as a `logical` leaf with no `value` key or `["!=", undefined]` from a hook or `rebase.data`. That is refused rather than read as a null test, and `details` names the `field` and `operator`. | Send a value of the column's type. To skip a condition, leave it out. To match SQL NULL, compare with `null` or use `is-null`. |
| `INVALID_HARD_PARAM` | 400 | `?hard=` is not `true` or `false`. Anything else is refused rather than read as "no" — a typo that soft-deletes when the caller asked to purge leaves them believing the data is gone. | Send `true` or `false`. |
| `INVALID_INCLUDE` | 400 | `?include=` is malformed: not a valid path list, or a per-relation options object of the wrong shape. A path nested past three hops is `INCLUDE_TOO_DEEP`, also a 400. Answered at the boundary rather than escaping the driver as a 500. | See the message; it names the offending path. |
| `INVALID_INPUT` | 400 | The body failed validation. | See the message. |
| `INVALID_LIMIT` | 400 | `?limit=` is not a whole number from 1 to the maximum (1000 by default); a larger one is refused, not clamped. A realtime subscription asking for a limit outside that range gets the same code as a WebSocket `ERROR` frame. | Lower the limit, and page through the rest. |
| `INVALID_LOGICAL_GROUP` | 400 | An `?or=` / `?and=` / `?not=` group is malformed or nested past the allowed depth. | See the message; it shows the flattening rule. |
| `INVALID_OFFSET` | 400 | `?offset=` is not a whole number of 0 or more. | Send a non-negative integer. |
| `INVALID_ORDER_BY` | 400 | `?orderBy=` is not `field`, `field:desc`, `field:desc:last`, or a JSON array of `{ field, direction, nulls }` — or names a direction other than `asc`/`desc`, or a NULL placement other than `first`/`last`. | See the message; it shows every spelling. |
| `INVALID_PAGE` | 400 | `?page=` is not a whole number of 1 or more. Pages are 1-based, so `?page=0` is a mistake rather than the first page. | Send `1` or higher, or use `?offset=`. |
| `INVALID_PARAM` | 400 | A query parameter is malformed. | See the message. |
| `INVALID_QUERY_BODY` | 400 | The body of a `POST …/query` holds a value the URL could not have carried: a list for a parameter the URL reads once (`fields`, `limit`, …), an object for a filter, or any parameter on the URL as well — a `POST …/query` reads every parameter from the body. | Spell each value as the URL does — a string, or a list for a repeated filter; `where`, `include`, `orderBy` and `vector` take JSON. See [Queries too long for a URL](/docs/backend/vector-search/#queries-too-long-for-a-url). |
| `INVALID_VECTOR` | 400 | `?vector=` is not a JSON array of numbers. | Send `[0.1,0.2,0.3]`. |
| `INVALID_VECTOR_DISTANCE` | 400 | `?vector_distance=` is not `cosine`, `l2` or `inner_product`. | Use one of those three. |
| `INVALID_VECTOR_THRESHOLD` | 400 | `?vector_threshold=` is not a number. | Send a number. |
| `INVALID_WHERE` | 400 | `?where=` is not a JSON object mapping fields to conditions. | Send `{"status":["==","active"]}`. |
| `KEY_IMMUTABLE` | 400 | An update names the row's key with a value other than the one it is addressed by — in the body, or written by a `beforeSave`. A row cannot move to another key: everything after the write (the read-back, `afterSave`, history, realtime) addresses it by the key it had. Refused before any hook runs, with nothing written, on every door. `details.violations` names the field. | Create the row under the new key and delete this one. Sending the key the row already has is fine. |
| `MISSING_AGGREGATE_SELECT` | 400 | The aggregate route was called with no `?select=`. | Add one, e.g. `?select=count()`. |
| `NOT_A_MATERIALIZED_VIEW` | 400 | `refresh()` was called on a table that does not serve a materialized view. | Refresh only a view defined with `defineView(…, { materialized: true })`. |
| `NO_TABLES` | 404 | The project serves no tables: none declared in `backend/schema`, and none in the database to introspect. When tables exist but row-level security is off on them, the message names them, with the SQL to enable it, and `details.unprotectedTables` lists them. Was `NO_COLLECTIONS`. | Create tables — a migration, SQL, or a `defineTable` file plus `corabase db push` — and restart. |
| `NOT_FOUND` | 404 | No row with that id in that table — or one that row-level security hides from this caller. | Check the id, then the table's `rls`. |
| `UNKNOWN_RELATION` | 400 / 404 | `?include=` names something that is not a relation on the table. The same code answers **404** when a nested *URL path* names one instead, e.g. `/api/data/authors/1/posts` where `authors` declares none — there the URL names nothing, so it is a not-found rather than a malformed request. | Check the relation's name — the message lists the ones the table has. A back-reference has to be declared on the parent to be traversable. |
| `ORDER_BY_FIELD_NOT_SORTABLE` | 400 | The sort names a field that is not sortable. | Sort on a column. |
| `PAGE_WITH_OFFSET` | 400 | `?page=` was combined with `?offset=` — or `page` with `offset` in a `find()`, which the client SDK, the in-process `rebase.data` and the offline client refuse with the same code before any request. They describe the same window, and `page` used to win silently over an `offset` the caller then never saw applied. | Send one of them. |
| `PAYLOAD_TOO_LARGE` | 413 | The body exceeds the configured limit. | Send less, or raise the limit. |
| `READ_ONLY_TRANSACTION` | 409 | An `afterRead` hook tried to write. A request-scoped read runs in a `READ ONLY` transaction, so neither the hook nor anything it calls may write. | Move the write out of the read: a background job, or `rebase.dataAsAdmin` from a cron job or a custom function. |
| `REFRESH_NOT_SUPPORTED` | 501 | `POST /api/data/<slug>/refresh` reached a data driver with no materialized views. | Nothing to refresh on this backend. |
| `RELATION_HAS_NO_PIVOT` | 400 | The write carried a link payload, but the path does not reach its target through a `manyToMany` that declares a `pivot` — so there is no junction row to put it on. | Declare `pivot` columns on the relation, or drop the payload from the write. See [Relations](/docs/collections/relations/). |
| `RELATION_MISCONFIGURED` | 500 | A relation does not resolve against the registered schema. The operation is refused rather than skipped: dropping it would report success for a write that never happened, or emptiness for rows that exist. | Run `corabase schema generate` if the generated schema is older than the database. |
| `RELATION_NOT_UNLINKABLE` | 400 | The relation cannot be unlinked from this side. | Write from the owning side. |
| `RELATION_NOT_WRITABLE` | 400 | The nested path is not a writable relation, or a create or update names a multi-hop `via` relation — only single-hop `via` relations are writable. `details.fields` lists the `via` keys. Nothing was written. | Write the rows the chain joins directly. See [Relations](/docs/collections/relations/#via--an-explicit-join-chain). |
| `RELATION_PIVOT_UNSUPPORTED` | 400 | The relation declares junction columns, but this data source cannot write them. | The link itself still works; only the payload on it does not. Check the driver's capabilities. |
| `RELATION_SOURCE_KEY_EMPTY` | 400 | A relation write had no source key to hang the link on. | Save the parent row first. |
| `RESULT_TOO_LARGE` | — | A statement sent over the realtime socket's `EXECUTE_SQL` — `admin.executeSql` from a client, the admin panel's catalogue reads — returned more than 128 MB of rows, so none of it was sent. Delivered as a WebSocket `ERROR` frame. The SQL console's own runs are not refused: they show the first rows. | Add a `LIMIT`, or select fewer columns, and read the result in parts. |
| `ROW_IN_TRASH` | 409 | An upsert's key belongs to a row in the trash (a soft-deleted row still holds its key). An upsert does not write into a deleted row, on any door: REST `?on_conflict=`, `/bulk` and `/_batch` upserts, the SDK and the realtime socket. Nothing was written. | Restore the row first (an update setting the soft-delete field to `null`), or purge it with `?hard=true` and upsert again. See [Soft delete](/docs/collections/soft-delete/). |
| `SCHEMA_DRIFT` | 500 | A table or column the code expects does not exist in the database. | `corabase db push` in development; redeploy on a managed tenant. |
| `SCORE_CURSOR_UNSUPPORTED` | 400 | `startAfter` was combined with `orderBy: "_score"`. Relevance is computed per query rather than stored, so it cannot key a cursor. | Page relevance with `limit`/`offset`, or order by a column. |
| `SQL_ERROR` | 400 | The database refused SQL a person wrote. Over the realtime socket's `EXECUTE_SQL` it is an `ERROR` frame carrying the database's message. `POST /api/admin/sql/csv` answers it before any of the file is sent: a syntax error, a write (the download runs read-only), more than one statement, or a role the connection may not take. | Fix the SQL. A download takes one `SELECT`, `WITH … SELECT`, `TABLE` or `VALUES`. |
| `VIEW_NOT_READABLE` | 403 | A caller holding none of a materialized view's `view.roles` read it, or asked to refresh it. A materialized view has no row-level security, so it is served whole and only to those roles. | Read it with one of the roles, or declare the caller's role in `view.roles`. |
| `TENANT_IMMUTABLE` | 400 | A write would move a row from one tenant to another. A row cannot change tenant. `details.violations` names the field. A trigger holds the same rule in the database, so SQL run as the caller fails with Postgres error `42501` and a message starting `TENANT_IMMUTABLE`. | Create the row in the other tenant and delete this one, or write with a role in `tenant.bypassRoles`. |
| `TENANT_MISMATCH` | 400 | The write names a tenant this caller does not belong to; the database would refuse it as well. | Write into a tenant the caller belongs to, or authenticate as one that belongs to it. |
| `TENANT_REQUIRED` | 400 | The table is tenant-scoped and the tenant cannot be inferred: the request carries none, or the caller belongs to several. | Send the tenant field explicitly, or authenticate as a caller belonging to exactly one. |
| `TRANSACTION_ABORTED` | 500 | A statement on the write's transaction failed and a hook caught the error. Postgres had already aborted the transaction, so the write was rolled back and nothing was stored. Only a `context.data` create, update or delete the database refused is undone on its own and safe to catch. | Let the failure throw, or check before running the statement. See [Transaction Semantics](/docs/collections/context-data-api/#transaction-semantics). |
| `UNKNOWN_FIELD` | 400 | `?fields=` names a field the table does not have. | Check the spelling; the message lists the valid fields. |
| `UNKNOWN_AGGREGATE_FIELD` | 400 | An aggregate or `groupBy` names a field the table does not have. | Check the spelling; the message lists the valid fields. |
| `UNKNOWN_FILTER_FIELD` | 400 | The filter names a field this table — or a relation's target — does not have, or a `.private()` column. | Check the spelling; the message lists the valid fields. |
| `UNKNOWN_FILTER_OPERATOR` | 400 | The filter names an operator that does not exist. | The message lists every operator. |
| `UNKNOWN_MESSAGE_TYPE` | 400 | A realtime socket frame has a `type` the server does not handle. Answered as an `ERROR` frame carrying the request's `requestId`, so the request settles instead of timing out. | Check the frame's `type`; the message names it. |
| `UNKNOWN_ORDER_BY_FIELD` | 400 | The sort names a field this table does not have. | Check the spelling; the message lists the valid fields. |
| `PRECONDITION_FAILED` | 412 | An `If-Match` named a version of the row that is no longer current: somebody wrote to it between the read and this write. Nothing was written. | Re-read the row, re-apply the change, and send the new `ETag`. |
| `UNKNOWN_RESPONSE_FIELD` | 400 | `?fields=` asks for a field the table does not have. | Check the spelling; the message lists the known fields. |
| `UNKNOWN_VECTOR_PROPERTY` | 400 | A vector search named a column that is not a `col.vector()` on this table. | The message lists the table's vector columns. |
| `UNSUPPORTED_MEDIA_TYPE` | 415 | The `Content-Type` is not one this route accepts. | Send the type the route documents. |
| `UNSUPPORTED_OPTION` | — | Thrown, not answered: a write through the in-process accessor (`context.data` in a hook, `rebase.data` in a function or cron) was given `ifMatch` or `idempotencyKey`. That door has no precondition check or idempotency store, so the option is refused before anything is written rather than ignored. | Drop the option there, or make the write through the HTTP client, which honours both. |
| `UNSUPPORTED_RELATION_FILTER` | 400 | The filter crosses a `via` relation, whose join path is authored one way only, so there is nothing to correlate a subquery back to. | Filter from the owning side. |
| `UNSUPPORTED_RELATION_FILTER_OPERATOR` | 400 | The operator is not defined for that field: a relation with no column on this row is filtered by membership, and pattern matching (`like`, `ilike` and their negations) only applies to text. | See the message; it lists what the field accepts. |
| `VALIDATION_CONSTRAINT` | 400 | A value broke a rule the column declares (`.validate()`, `.notNull()`, `.oneOf()`) — a length, a range, a pattern, a required field, a value outside the list. Each entry of `details.violations` carries a `code`: `required`, `min_length`, `max_length`, `length`, `min`, `max`, `less_than`, `more_than`, `positive`, `negative`, `integer`, `pattern`, `email`, `url`, `enum`, `min_items`, `max_items`, `unique_items` (an array holds the same item twice, `$push` included), `unique_by` (two items of a JSON array share a value in a field named by `uniqueBy`), `date_min`, `date_max`, `geopoint_range`. | See the message; it names the table, the column and each violation. |
| `VALIDATION_EXCLUDED_FIELDS` | 400 | The body writes a column marked `.private()`, or `.access({ write: [] })` — the same rule, two spellings. Those are the server's to set: a password hash, a verification token. Unlike `FIELD_NOT_WRITABLE` this is the same answer for every caller, `admin` included. | Remove the field. See [Field access](/docs/collections/field-access/). |
| `VALIDATION_INVALID_VALUE` | 400 | A value does not fit its column type. | See the message; it names the column. |
| `VALIDATION_UNKNOWN_FIELDS` | 400 | The body names a field the table does not have — including an `id` argument on a table keyed on something else. | Check the spelling; the message ("Table 'x' has no column 'f'. Known columns: …") lists the columns. |
| `VECTOR_CURSOR_UNSUPPORTED` | 400 | A cursor (`after` / `startAfter`) was combined with a vector search. Rows are ordered by a distance computed per query, which cannot key a cursor, so a vector listing carries no `nextCursor`. | Page nearest rows with `limit`/`offset`. |
| `WRITE_DENIED` | 403 | A security rule or row-level-security policy refused the write. | Check the table's `rls`. |

## `PG_<SQLSTATE>` — a constraint the database refused

A write that Postgres rejects for a reason that is *the caller's data* answers
with the SQLSTATE in the code: `PG_23505`, `PG_23503`, and so on. That is a
family, not a list — Postgres defines hundreds of SQLSTATEs — but only two
classes ever reach it, because only those two are the caller's fault:

- **class 23**, integrity constraint violation: a duplicate, a foreign key that
  points at nothing, a NOT NULL column left empty;
- **class 22**, data exception: a value the column's type cannot hold.

Everything else — a dropped connection, a missing column, a privilege problem —
is the server's, and stays a `500`. So `code.startsWith("PG_")` is a safe test
for "the row I sent was wrong", and the four below are the ones a client
actually meets. `details.dbCode` carries the same SQLSTATE for all of them, and
the message names the constraint.

| Code | Status | Means | Do |
| --- | --- | --- | --- |
| `PG_22P02` | 400 | A value could not be read as the column's type — the write-side twin of `INVALID_FILTER_VALUE`. | Send a value of the column's type. |
| `PG_23502` | 400 | A `NOT NULL` column was left empty. | Send the field, or give the column a default. |
| `PG_23503` | 400 / 409 | On a save, a foreign key points at a row that does not exist (400). On a delete, other rows still reference this one (409; a `RESTRICT` key raises `PG_23001`, also 409). | Create the target row first, or fix the id; for a delete, remove or re-point the referencing rows first. |
| `PG_23505` | 409 | A unique constraint was violated. The message names the constraint. | Use a different value, or update the existing row. |

## Storage

| Code | Status | Means | Do |
| --- | --- | --- | --- |
| `INVALID_LIST_OPTIONS` | 400 | A storage listing's `maxResults` is not a whole number of at least 1, or its `pageToken` is not one the source issued. A page size below one used to answer an empty page carrying the same token, so a `while (pageToken)` loop never ended. | Send a positive `maxResults`, and pass back `nextPageToken` unchanged. |
| `INVALID_STORAGE_BUCKET` | 400 | The bucket name is malformed. | Check the name. |
| `INVALID_STORAGE_KEY` | 400 | The object key is malformed, escapes its prefix, or is under a reserved prefix (`_rebase/renditions/`, `_rebase/maintenance/`). | Check the key. |
| `INVALID_TRANSFORM_OPTIONS` | 400 | The image-transform parameters are out of range or contradictory. | See [Storage](/docs/backend/storage/). |
| `STORAGE_BROKER_REFUSED` | 502 | Platform storage (`STORAGE_TYPE=platform`) asked the platform's storage broker to sign a request, and the broker refused it for a reason this server does not know. The message carries the broker's code and reason. | Check the platform's status; if it persists, report the code. |
| `STORAGE_FILE_TOO_LARGE` | 413 | The upload exceeds the `maxBytes` the target `col.storage()` column declares. Enforced on the server, not only in the browser. `details` carries the column, the limit and the actual size. | Upload a smaller file, or raise `maxBytes` on the column. |
| `STORAGE_FILE_TYPE_REFUSED` | 400 | The upload's type is not in the column's `accept` list, or not in the storage source's own `allowedMimeTypes`. `details` carries the column (or the source's list), the accepted list and the content type sent. | Upload an accepted type, or widen `accept` / `allowedMimeTypes`. |
| `STORAGE_MISCONFIGURED` | 502 | The S3 or GCS bucket this source is configured with does not exist, or the provider refused this deployment's credentials for it. The message names the bucket; `details.reason` is `NoSuchBucket` or the provider's refusal. A missing bucket used to read as "file not found" on every file. | Fix the bucket name (`S3_BUCKET` / `GCS_BUCKET`, `__<KEY>` for a named source) or the credentials' permissions. |
| `STORAGE_NOT_CONFIGURED` | 501 / 503 | No storage backend is configured on this server, or none is the default and the request names no storage source; the message names the sources that are served (501). A resumable upload whose source disappeared before it finished is a 503. | Configure S3, GCS, or local storage, or name a source with `?storageId=`. |
| `STORAGE_OBJECT_TOO_LARGE` | 413 | A platform-storage upload needs more parts than the object store allows for one object. | Upload a smaller file. |
| `STORAGE_PROVIDER_ERROR` | 502 | The object store refused a platform-storage transfer the broker had signed, or answered without what the transfer needs (an upload id, a part's ETag). `details.status` is the store's HTTP status. | Retry; if it persists, check the platform's status. |
| `STORAGE_QUOTA_EXCEEDED` | 413 | The project's platform storage is full, so the broker would not sign the upload. | Delete files, or raise the project's storage limit. |
| `STORAGE_RATE_LIMITED` | 429 | The platform's storage broker is throttling this project's requests. | Back off and retry. |
| `STORAGE_SAME_LOCATION` | 400 | `POST /api/admin/storage/move` with `deleteSource` (`corabase storage move --delete-source`) between two sources that store in the same bucket or directory. Every file would count as already in the target, being the same file, and deleting the source's copy would delete the only one. Nothing was moved or deleted. | Point the column at the other source; its files are already there. |
| `STORAGE_SCAN_INCOMPLETE` | 409 | `DELETE /api/admin/storage/orphans` (`corabase storage orphans --delete`) could not read every table, so a file one of them names would look unused. With `?scan=`, the scan it names is the one that could not read every table. Nothing was deleted; `details.unscanned` names each table and why it could not be read. | Fix what stops those tables from being read, and run it again. |
| `STORAGE_SCAN_NOT_FOUND` | 404 | `GET /api/admin/storage/orphans/scans/:id` or `DELETE /api/admin/storage/orphans?scan=:id` names a scan the source does not hold. Scans are kept for 7 days, in the source they scanned, so a `storageId` different from the scan's also finds none. | Pass the scan's `storageId`, or start another scan. |
| `STORAGE_SCAN_NOT_COMPLETE` | 409 | `DELETE /api/admin/storage/orphans?scan=:id` names a scan that is still `queued` or `running`, or that `failed`. Nothing was deleted; `details.status` says which. | Wait for the scan to complete, or start another. |
| `STORAGE_SCAN_EXPIRED` | 409 | `DELETE /api/admin/storage/orphans?scan=:id` names a scan that completed more than 15 minutes ago. Nothing was deleted. | Start another scan, and delete from it. |
| `STORAGE_SCAN_DELETION_STARTED` | 409 | `DELETE /api/admin/storage/orphans?scan=:id` names a scan whose orphans are already being deleted. | Read the scan's `deletion` with `GET /api/admin/storage/orphans/scans/:id`. |
| `STORAGE_SOURCE_NOT_CONFIGURED` | 501 | The storage source is declared but has no credentials here. | Set that source's environment variables. |
| `STORAGE_UNAVAILABLE` | 503 | The platform's storage broker is unreachable, or is not counting uploads against the quota for a moment. Reads of a file fetched in the last hour keep working through an outage. | Retry shortly. |
| `STORAGE_WRITE_FAILED` | 502 | The storage backend refused or dropped the write. | Check its own logs and credentials. |
| `TRANSFORM_OVERLOADED` | 503 | Too many image transforms are in flight. | Retry; consider a CDN in front. |
| `UNKNOWN_STORAGE_SOURCE` | 400 / 404 | The request named a storage source (`?storageId=`) this project does not declare. A `bucket` this deployment does not serve is the same code at **404** (on a listing, and on an upload, a folder or a resumable upload to S3 or GCS) — the store is what is missing, and `details` names the buckets and the sources that do exist. Both used to come back as "file not found", identical to a key that is simply absent. | Declare the source in `config/resources.ts`, or check `GET /api/storage/sources`. |
| `UPLOAD_LOCKED` | 423 | A resumable upload's `PATCH` arrived while another chunk of the same upload was still being received — almost always a client retrying the chunk in flight. It is refused rather than queued, as tusd does. | Ask for the offset with `HEAD /api/storage/tus/:id` and resume from there; tus-js-client backs off and retries on its own. See [Resumable uploads (TUS)](/docs/backend/storage-resumable-uploads/). |

## Custom functions

| Code | Status | Means | Do |
| --- | --- | --- | --- |
| `FUNCTION_NOT_FOUND` | 404 | No function of that name is served — or one is, and its own routes do not cover the path after it. A signed-in caller is also told what *is* served; an anonymous one is not, because that list is an inventory of every custom endpoint. When a file of that name failed to load, the message tells a signed-in caller so, naming the file: that is the difference between a typo and a broken deploy. An anonymous caller gets the plain unknown-name answer, as for a name that matches nothing. | Check the name against `GET /api/functions`, or the boot log for a file that did not load. |
| `FUNCTION_TIMEOUT` | 504 | The handler exceeded its timeout. It is still running; it cannot be cancelled from here. The message and `details` (`{ timeoutMs, source }`) say which limit applied and where it was set. | Give outbound calls an `AbortSignal`, declare the function's own `timeoutMs` (`defineFunction(…, { timeoutMs })`, at most `CORABASE_FUNCTIONS_MAX_TIMEOUT_MS`), or raise `CORABASE_FUNCTIONS_TIMEOUT_MS`. |
| `FUNCTIONS_UPSTREAM_UNREACHABLE` | 502 | This process proxies functions to another one, which did not answer. | Check that the functions unit is running. |

## SQL functions as RPC

`POST /api/rpc/<name>` — see [SQL functions as RPC](/docs/backend/rpc/). A bad argument is `VALIDATION_CONSTRAINT` (400), with `details.violations` naming each field, as on the data API; a credential without `data:read` is `SCOPE_MISSING` (403); a public RPC over its limit is `RATE_LIMITED` (429).

| Code | Status | Means | Do |
| --- | --- | --- | --- |
| `RPC_NOT_FOUND` | 404 | No `defineRpc` of that name is exported from `backend/schema/index.ts`. Only declared functions are callable, so a function the database has and nobody declared answers this too. | Declare it with `defineRpc`, or check the name. |
| `METHOD_NOT_ALLOWED` | 405 | The RPC exists, and is called with another method than `POST`. The response carries `Allow: POST`. | `POST` a JSON body of named arguments. |
| `INVALID_RPC_BODY` | 400 | The body is JSON, and not an object of named arguments (an array, a string). | Send `{ "argument": value }`, or no body for no arguments. |
| `RPC_ARGUMENTS_MISMATCH` | 400 | No overload of the SQL function takes the arguments sent: a parameter without a `DEFAULT` was left out, or one it does not have was named. The message lists what it takes. | Send what the function takes, and mark it `.required()` in `args`. |
| `RPC_INVALID_ARGUMENT` | 400 | Postgres refused a value for the function's parameter type (a class 22 SQLSTATE): `"abc"` for a `uuid`, a label outside an enum. | Send a value of the parameter's type. |
| `RPC_EXCEPTION` | 400, or the status a `PTnnn` SQLSTATE names | The function raised an exception: `RAISE EXCEPTION '…'` answers 400 with its message, and `details` carries `sqlState`, `detail` and `hint`; `RAISE SQLSTATE 'PT404'` answers 404, as PostgREST does. | The message is the function's own. |
| `RPC_READ_ONLY` | 500 | The function wrote, and an RPC runs in a read-only transaction unless it is declared `write: true`. | Add `write: true` to its `defineRpc`. |
| `RPC_FUNCTION_MISSING` | 500 | The RPC is declared and the database has no function of that schema and name. Postgres stores an unquoted name in lower case. | Create the function, or fix the name or `schema` in `defineRpc`. |
| `RPC_AMBIGUOUS` | 500 | Several overloads of the function take the arguments sent. | Drop the overloads the RPC should not reach, or rename them. |

## Push notifications

| Code | Status | Means | Do |
| --- | --- | --- | --- |
| `PUSH_ENDPOINT_REFUSED` | 400 | The subscription's endpoint is not on a push service browsers use (FCM, Mozilla, Apple, Windows) over `https`. The server posts to that address on every send, so it takes no other. | Send `PushSubscription.toJSON()` as the browser produced it, or list a test push service in `push.allowedHosts`. See [Push notifications](/docs/backend/push-notifications/#routes). |
| `PUSH_NEEDS_A_USER` | 403 | An API key or the service key called a push route. A subscription is a signed-in person's browser. | Call it with that person's session. |
| `PUSH_NOT_CONFIGURED` | 503 | Push is on, but cannot send: no VAPID keys in production, or its table could not be prepared. The message says which. | Set `CORABASE_VAPID_PUBLIC_KEY`, `CORABASE_VAPID_PRIVATE_KEY` and `CORABASE_VAPID_SUBJECT`. See [Push notifications](/docs/backend/push-notifications/#keys). |

## Cron jobs

| Code | Status | Means | Do |
| --- | --- | --- | --- |
| `CRON_JOB_ALREADY_EXECUTING` | 409 | A manual trigger of a cron job that is already running — on the process that answered, or on another one holding the job's run lease, such as the worker behind an `api` process. Nothing ran. The skip is in the job's history, and `details.log` is that entry; its line names the process running the job. | Try again when that run has finished. See [Cron Jobs](/docs/backend/cron-across-instances/#concurrency-guarding). |

## Admin surfaces and schema editing

These say a feature is off or unconfigured rather than that the request was
wrong. Each is also reported on the corresponding `/status` route with a `200`,
so a panel can grey the feature out instead of showing an error.

| Code | Status | Means | Do |
| --- | --- | --- | --- |
| `ADMIN_SURFACE_UNAVAILABLE` | 501 | An admin-only surface was called on a server with no authentication configured, so nothing can tell an admin from a stranger. | Set `auth.jwtSecret`, or pass an `AuthAdapter`. |
| `BRANCH_DIFF_STALE` | 409 | `POST /api/admin/branches/:name/merge` was sent the fingerprint of a diff that is no longer true: the branch or its parent changed since. Nothing was written. | Read the diff again, review it, and merge with its new `fingerprint`. |
| `BRANCH_DIFF_UNSUPPORTED` | 501 | The data source cannot compare branches: it has no SQL, or no branching (no admin connection). | Use a Postgres backend with `adminConnectionString` set. |
| `BRANCH_MERGE_BLOCKED` | 409 | A table that differs cannot be merged — added or dropped by the branch, columns or primary key that differ, no primary key, too many rows to match, or rewritten since the branch was made (`TABLE_REWRITTEN`). A table whose rows could not be matched blocks even when its counts read 0: they are unknown, not zero. `details.tables` names each, with why. Nothing was written. | Apply the schema with your migrations first, or merge with `skipBlocked: true` to leave those tables alone. |
| `BRANCH_MERGE_CONFLICT` | 409 | Rows were changed on both the branch and its parent, and `onConflict` was `"abort"` (the default); or the parent refused part of the merge — a row changed meanwhile, a trigger skipped it, a policy hid it. Nothing was written. | Choose which side wins with `onConflict: "branch"` or `"target"`, or read the diff again. |
| `BRANCH_MERGE_FAILED` | 409 | The parent refused the branch's rows inside the merge statement — a constraint, an enum label or a foreign key it holds and the branch's rows break, usually because the two schemas differ. `details` carries `sqlState`, `table`, `constraint` and `detail`. Nothing was written. | Read the diff's schema changes, bring the parent's schema in line with your migrations, or fix the branch's rows, then merge again. |
| `BRANCH_NOT_FOUND` | 404 | No branch has that name in the registry. | `corabase db branch list`, or the Branches pane, lists the ones there are. |
| `CONTRACT_UNAVAILABLE` | 404 | The project contract is served only when authentication is configured — it describes every table and relation. | Configure auth. `/meta/schema-version` is always served. |
| `DEV_MAILBOX_UNAVAILABLE` | 501 | No development mailbox is active. Mail is captured only when `SMTP_HOST` is unset and `NODE_ENV` is not production. | Unset `SMTP_HOST` in development, or read the real inbox. |
| `DOCS_UNAVAILABLE` | 404 | `GET /api/docs` is served to the callers `GET /api/schema/tables` describes tables to, and this server has no authentication configured, so there is nobody to describe them to. | Configure auth, or publish the whole document to everyone with `enableSwagger: true` (`CORABASE_ENABLE_SWAGGER=true`). |
| `INVALID_CHANGE` | 400 | The proposed schema change is not well-formed. | See the message. |
| `SCHEMA_CHANGE_FAILED` | 400 | Applying a planned schema change failed for a reason more specific codes do not cover. | See the message; it is the underlying failure verbatim. |
| `SCHEMA_CHANGE_UNAPPLICABLE` | 400 | The change is valid and cannot be applied to the schema as it stands. | See the message. |
| `SCHEMA_EDIT_DIRTY_TREE` | 409 | The repository has uncommitted changes, so the edit could not be applied safely. | Commit or stash, then retry. |
| `SCHEMA_EDIT_REFUSED` | 400 | The schema editor refused the edit: what it would change is written in code it does not rewrite (a spread, a helper, a computed key), or the edit is one it never makes (renaming a table, removing the last rule). `details.problems` lists each. Nothing was written. | See the message. Make the change in `backend/schema` by hand. |
| `SCHEMA_EDIT_DOES_NOT_COMPILE` | 400 | The edit can be made, but the schema it leaves would not compile — a relation to a table it deletes, a rule naming a removed column. `details.problems` holds the compiler's findings, each with its table and column. Nothing was written. | Change the tables it depends on first, or make the change in `backend/schema` by hand. |
| `SCHEMA_EDIT_STALE_FILE` | 409 | A file the edit rewrites changed on disk since the edit was prepared (an IDE save, another process). Nothing was written. | Reload, and make the edit again against the file as it is now. |
| `SCHEMA_EDIT_REQUIRES_A_PERSON` | 403 | An API key or other machine principal tried to apply a schema change. | Sign in as a user, or set `liveSchema.allowMachineApply`. |
| `SCHEMA_EDITING_NO_COLLECTIONS_DIR` | 501 | Live schema editing needs `schemaDir` (the `backend/schema` directory) or `liveSchema.repository`, and this server was started with neither. The code keeps its old name. | Configure one. |
| `SCHEMA_EDITING_NO_REPOSITORY` | 503 | Planning works; there is no repository to commit the change to — a deployment running a built bundle, or a server whose `backend/schema` is in no git repository (an apply is always committed). | Run `git init` in the project and restart the server (the repository is found at boot), or set `liveSchema.repository`. |
| `SCHEMA_EDITING_PROVISIONING_OFF` | 409 | This deployment changes nothing in its database (`CORABASE_PROVISION=false`), so a change cannot be applied from the panel. | Commit it as source only, and let the process that changes the database apply it. |
| `SCHEMA_EDITING_UNSUPPORTED` | 503 | This driver cannot plan schema changes. | Live editing is available on Postgres. |
| `SCHEMA_EDITOR_BAAS_MODE` | 501 | Tables are introspected from the database here, so there are no source files to edit. | Change the schema with a migration. |
| `SCHEMA_EDITOR_DISABLED` | 501 | The schema editor is turned off for this server. A built bundle always answers this. | Turn it on with `schemaEditor`. On a bundle, set `CORABASE_LIVE_SCHEMA_REPOSITORY` to edit `backend/schema` through a repository — see [Live schema editing](/docs/backend/live-schema-editing#from-a-built-bundle). |
| `SCHEMA_EDITOR_MISSING_DEPENDENCY` | 501 | The schema editor needs `ts-morph`, which is not installed. | Install it in the package that runs the backend, then restart it: `pnpm --dir backend add -D ts-morph@28.0.0` from the root of a scaffolded project, or `pnpm add -D ts-morph@28.0.0` where the backend is the project. The message names the command for your project. |
| `SCHEMA_EDITOR_NO_COLLECTIONS_DIR` | 501 | The server has no `schemaDir`, so the editor has nothing to write to. The code keeps its old name. | Set `schemaDir`. |
| `SCHEMA_EDITOR_PRODUCTION` | 501 | The editor is off under `NODE_ENV=production`: a deployed server's files are rebuilt from your repository on every deploy, so an edit here would be discarded. | Edit `backend/schema` in development and deploy, or configure `liveSchema.repository` to commit them there. |
| `SCHEMA_UNAVAILABLE` | 404 | `GET /api/schema/tables` on a backend with no authentication configured: there is no caller to redact the tables for, and `auth.requireAuth: false` does not change that. | Configure an auth adapter or `auth.jwtSecret`. See [Endpoints](/docs/backend/endpoints/#schema). |
| `TABLE_NOT_FOUND` | 404 | `GET /api/schema/tables/:slug` names a table this caller is not served — none by that slug, or one its credential's scopes do not reach. | Check the slug, and the credential's `data:*` scopes. |
| `UI_PREFERENCES_NEED_A_PERSON` | 403 | `/api/admin/ui-config` was called with an API key, a platform token or the service key. UI preferences belong to a signed-in person. | Sign in as a user. |
| `UI_PREFERENCES_TOO_LARGE` | 413 | One table's UI preferences are larger than 64 KB. | Save less: preferences hold presentation, not data. |
| `UI_PREFERENCES_UNSUPPORTED` | 501 | This backend's driver cannot run SQL, so it stores no UI preferences; the panel keeps them in the browser. | Nothing to fix: preferences stay per browser. |
| `UI_CONFIG_FILE_INVALID` | 500 | `frontend/src/cms/ui-config.json`, where the workspace's UI preferences are written in development, is not valid JSON. | Fix or delete it; the panel rewrites it on the next save. |
| `SQL_EXPORT_UNSUPPORTED` | 501 | `POST /api/admin/sql/csv` cannot stream a result here: the in-process development database (PGlite) has one connection, and a cursor held across a download would hold every other query behind it; or the data source has no SQL cursor. | Point `DATABASE_URL` at a Postgres of your own (`corabase dev --docker` starts one), or add a `LIMIT` and export the rows on screen. |
| `SQL_SNIPPETS_NEED_A_USER` | 403 | `/api/admin/sql/snippets` was called with a credential that names no person (the service key). Saved SQL snippets belong to a signed-in person. | Sign in as a user. |
| `SQL_SNIPPETS_UNSUPPORTED` | 501 | The data source runs no SQL, so it has nowhere to keep saved snippets; the SQL console keeps them in the browser. | Nothing to fix: snippets stay per browser. |

### Schema reconcile

[`corabase schema reconcile`](/docs/cli/schema/#corabase-schema-reconcile) plans
through `POST /api/admin/schema/reconcile/plan` and applies through
`/reconcile/apply`. A refusal changes nothing; only `SCHEMA_RECONCILE_FAILED`
leaves part of a plan applied.

| Code | Status | Means | Do |
| --- | --- | --- | --- |
| `INVALID_RECONCILE` | 400 | The body is not a JSON object, or `drop` is not a list of `"<table>.<column>"` strings. | Send `{ "drop": ["voice_cache.wav"] }`, or leave `drop` out. |
| `SCHEMA_RECONCILE_FAILED` | 400 | A statement failed partway through. The statements before it ran and stay applied; `details.applied` lists them. | Fix what the message names, then plan again: the new plan leaves out what already ran. |
| `SCHEMA_RECONCILE_INVALID` | 400 | The plan cannot be applied, and the message lists why: a `drop` that is not `<table>.<column>`, names no table or no column, or names a column the table still declares. `details.plan` is the plan. | Fix the `drop` list. A declared column is dropped by removing it from its `defineTable`, deploying, then reconciling. |
| `SCHEMA_RECONCILE_STALE` | 409 | The database or the tables changed since the plan you confirmed. `details.plan` is the new one. | Review the new plan and confirm its `digest`. |
| `SCHEMA_RECONCILE_UNCONFIRMED` | 400 | `/reconcile/apply` was sent no `confirm`. | Plan first and send the plan's `digest` as `confirm`. The CLI does this once you type `yes`. |
| `SCHEMA_RECONCILE_UNSUPPORTED` | 503 | This backend's driver cannot plan a reconcile, or cannot run SQL. | Reconcile works on Postgres. |

### Why a branch's table cannot be merged

`BRANCH_MERGE_BLOCKED` names each table it refused in `details.tables`, with one
of these codes. The same code is on the table's `blocked` in the diff itself,
so Studio can say so before anyone presses **Merge**. None is a response of its
own.

| Code | Status | Means | Do |
| --- | --- | --- | --- |
| `COLUMNS_DIFFER` | — | The table's columns differ between the branch and its parent. Rows are compared on the columns they share. | Add the missing columns to the parent with your migrations (`corabase db push`), then merge. A migration that rewrites the table — a column type change — turns it into `TABLE_REWRITTEN`: merge before such a change, or make the branch again after it. |
| `NO_PRIMARY_KEY` | — | The table has no primary key, so rows cannot be matched one by one; the diff gives its row counts only. | Give the table a primary key, or move its rows by hand. |
| `PRIMARY_KEY_DIFFERS` | — | The primary key's columns, or their types, differ between the two. | Apply the schema to the parent first. |
| `TABLE_ADDED` | — | The branch created the table. A merge never creates one. | Create it on the parent with your migrations, then merge its rows. |
| `TABLE_DROPPED` | — | The branch dropped the table. A merge never drops one. | Drop it with your migrations. |
| `TABLE_REWRITTEN` | — | One side wrote every row of the table anew after the branch was made — a column type change, an `ADD COLUMN` with a volatile default, `VACUUM FULL`, `CLUSTER` — so every row reads as written since and which side changed which row can no longer be told. | Merge the branch before such a migration, or make the branch again from the parent after it. |
| `TOO_LARGE` | — | The table holds more rows on a side than a diff matches one by one (100,000 by default, `maxRowsPerTable`). | Raise `maxRowsPerTable` on both the diff and the merge, or move the rows another way. |

## Generic codes

A route uses one of these when nothing more specific applies.

| Code | Status | Means | Do |
| --- | --- | --- | --- |
| `BAD_REQUEST` | 400 | Malformed, and nothing more specific applies. | See the message. |
| `UNAUTHORIZED` | 401 | Not authenticated, or the credential was rejected. | Sign in or refresh. |
| `FORBIDDEN` | 403 | Authenticated, and not allowed. | Retrying as the same identity will not help. |
| `CONFLICT` | 409 | A conflict with existing state. | See the message. |
| `INTERNAL_ERROR` | 500 | Something on the server failed. The message is generic on purpose. | Quote the `requestId`; the reason is in the logs. |
| `NOT_CONFIGURED` | 503 | A dependency this route needs is not configured on this server. | See the message. |
| `SERVICE_UNAVAILABLE` | 503 | A service the request depends on could not be reached: an S3 or MinIO bucket, or a host a function `fetch()`es that refuses the connection or does not resolve. The server log names the host; the response does not. An unreachable database is `DATABASE_UNAVAILABLE`. A connection to such a service that fails answers this. | Retry; check the logs. |

## Keeping this page true

`pnpm verify:docs` fails when a code the server can raise is missing from these
tables, when a table lists a code nothing can raise, when a row's statuses are not
exactly the ones the source raises the code with, or when a code family like `PG_<SQLSTATE>` has no row
for a SQLSTATE callers meet. The stage is
`tooling/scripts/docs-verify/check-error-codes.mjs`.

It checks itself first. The scan reads codes out of TypeScript rather than out of
a running server, so its blind spots are silent by construction: it once could
not see a code passed through a one-line wrapper, or one written after a message
containing a `)`, and reported "every code the server can raise is documented"
over a page missing seventeen of them. So the stage runs a fixture of exactly
those shapes before it reads this page, and refuses to report anything if it
cannot see them.
