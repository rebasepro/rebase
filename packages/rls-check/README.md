# @rebasepro/rls-check

Audit Row-Level Security on any PostgreSQL database. One command, no configuration, no account, nothing to install.

```sh
npx @rebasepro/rls-check
```

ESM-only: `"type": "module"` with no CommonJS build. It is a command, so that
matters only if you import it — and on Node `>=22.22.0`, the floor it declares,
`require()` of it resolves too: Node has supported `require(esm)` from 22.12.

Run it in your project directory and it finds the database itself: `DATABASE_URL`, then `POSTGRES_URL`, then a `.env` beside you. To scan some other database, paste its string at a hidden prompt — `read -rs DATABASE_URL && export DATABASE_URL && npx @rebasepro/rls-check` — so the password lands in neither npm's echo of the command nor your shell history, which is where `DATABASE_URL="…"` typed on the command line, or an argument, would put it.

It also takes the connection string as an argument, but prefer not to: npm echoes the command line before the program starts and your shell records it, so the password lands in two places `rls-check` cannot redact. Writing `$DATABASE_URL` there does not help — the shell expands it before npm sees it.

It works against Supabase, Neon, RDS, Cloud SQL, Postgres in a container on your laptop, or anything else that speaks the wire protocol. It knows nothing about your framework and asks nothing of your codebase.

**It is read-only.** It runs inside one `BEGIN READ ONLY` transaction with a `SET LOCAL statement_timeout`, and issues `SELECT`s against the system catalogs (`pg_class` and its ACLs, `pg_policies`, `pg_proc`, `pg_roles` …) and nothing else. It writes nothing, sets nothing for the session (a shared or pooled session is left as it was found), and sends nothing anywhere. There is no telemetry, no upload, and no network access beyond the connection you give it.

---

## What it finds

The failures that make a Postgres database leak in practice, rather than the ones that are easy to check for:

- tables served to an anonymous role with RLS switched off, so the policies on them never run;
- policies that look like access control but evaluate to `true` for every row;
- `auth.uid() IS NOT NULL`-shaped policies, which separate signed-in from signed-out callers and scope nothing;
- views and materialized views that read past the RLS on their base tables because they run as their owner;
- a bare column inside an `EXISTS` subquery that Postgres silently binds to the *inner* table, turning a tenant filter into a tautology — which the catalog stores as the column compared with itself;
- many-to-many join tables left unprotected between two protected endpoints — the whole edge list, readable;
- `SECURITY DEFINER` routines with an unpinned `search_path`;
- `GRANT`s to `PUBLIC`, and policies pointed at roles nothing can connect as.

## Example

A scan of a Supabase project, `--no-color`:

```
rls-check 0.17.3  ·  read-only Row-Level Security audit
────────────────────────────────────────────────────────────────────────────────────────

Database  db.hjklqwertyuiop.supabase.co:5432/postgres
Server    PostgreSQL 15.8 on aarch64-unknown-linux-gnu
Platform  Supabase
Exposed   PUBLIC, anon, authenticated (add yours with --role)
Scanned   1 schema · 3 tables · 2 policies · 15 checks

Note  This scan connected as a role that row-level security cannot constrain — a
      superuser, a table owner, or a role with BYPASSRLS. That is why it can read the
      true catalog, and it is also why nothing below describes what this connection
      experiences. The findings are about what OTHER roles get.

CRITICAL  ·  3 findings
────────────────────────────────────────────────────────────────────────────────────────

  [critical] policy-always-true  public.contact_messages · policy "anyone can write"
      Policy "anyone can write" on public.contact_messages is WITH CHECK (true) for anon

      This permissive INSERT policy's WITH CHECK expression is a constant truth, so it
      matches every row for anon. Permissive policies are ORed together, so this one
      alone satisfies the table's row filter no matter how strict the others are.
      Impact  If this table is reachable over an API as anon, a caller can act on every
              row — the policy applies no scoping whatsoever.
      Fix
          -- Replace the constant with the scoping you intended, e.g.:
          ALTER POLICY "anyone can write" ON "public"."contact_messages"
              WITH CHECK (user_id = auth.uid());
          -- or, if unconditional access really is intended, drop the policy and say so
          -- with an explicit grant instead:
          -- DROP POLICY "anyone can write" ON "public"."contact_messages";
      Docs    https://corabase.dev/docs/rls-check#policy-always-true

  [critical] rls-disabled  public.profiles
      public.profiles has row-level security disabled and is granted to anon and
      authenticated

      Row-level security is not enabled on this table, so Postgres applies no per-row
      filter at all — policies, if any exist, are never consulted. anon and
      authenticated hold DELETE, INSERT, SELECT and UPDATE on it.
      Impact  If this table is reachable over an API that connects as anon and
              authenticated, a caller can read every row and delete, insert and update
              any row, with no tenant or owner scoping.
      Fix
          ALTER TABLE "public"."profiles" ENABLE ROW LEVEL SECURITY;
          -- Enabling RLS with no policies denies every row to everyone but the owner,
          -- so add the policy you intend in the same migration, for example:
          -- CREATE POLICY "profiles_owner_select" ON "public"."profiles"
          --     FOR SELECT TO "anon" USING (user_id = auth.uid());
      Docs    https://corabase.dev/docs/rls-check#rls-disabled

  [critical] view-bypasses-rls  public.user_stats
      View public.user_stats reads public.orders without security_invoker and is
      readable by anon

      The view is owned by postgres and `security_invoker` is not set, so its query
      executes with postgres's privileges rather than the caller's. Row-level security
      on public.orders is evaluated for postgres, not for the role that selected from
      the view.
      Impact  If this view is reachable over an API as anon, a caller reads rows from
              public.orders that the policies on that table were written to withhold —
              the view is an unfiltered path around them.
      Fix
          ALTER VIEW "public"."user_stats" SET (security_invoker = true);
          -- Callers then need their own SELECT privilege on public.orders, and the
          -- policies there apply to them.
      Docs    https://corabase.dev/docs/rls-check#view-bypasses-rls

HIGH  ·  1 finding
────────────────────────────────────────────────────────────────────────────────────────

  [high] anonymous-write-allowed  public.contact_messages · policy "anyone can write"
      public.contact_messages accepts unauthenticated insert via policy "anyone can
      write"

      Policy "anyone can write" is a permissive INSERT policy for anon, and its check
      expression is a constant truth, so every row satisfies it. anon also holds INSERT
      on the table, so both the privilege check and the row check pass for a request
      that carries no credentials.
      Impact  An unauthenticated caller reaching this database over an API can insert
              rows in public.contact_messages at will — inserting records attributed to
              other users, or modifying rows they do not own.
      Fix
          -- Scope the write to the caller, or take the privilege away entirely:
          ALTER POLICY "anyone can write" ON "public"."contact_messages"
              WITH CHECK (user_id = auth.uid());
          -- and if anonymous writes are never intended:
          REVOKE INSERT ON "public"."contact_messages" FROM "anon";
      Docs    https://corabase.dev/docs/rls-check#anonymous-write-allowed

────────────────────────────────────────────────────────────────────────────────────────
Summary

  critical 3   high 1   medium 0   low 0   info 0
  4 confirmed · 0 worth checking · 15 checks run against 3 tables in 1 schema
  1 of 3 tables have row-level security disabled

  Exit code 1 — at least one finding is "high" or worse (--fail-on high).
  Scanned 2026-09-05T09:14:02.881Z · read-only, and nothing left this machine.

rls-check is free and maintained by the team behind Corabase — https://corabase.dev
```

That run found nothing heuristic. When it does, the heuristic findings go in a `WORTH CHECKING` section of their own, after the confident ones — mixing "this table is public" with "this might be a join table" is how a scanner teaches people to ignore it.

The `Exposed` line is worth reading before the findings: a check that calls a table exposed does so only when one of those roles can reach it — holds a privilege on it, and `USAGE` on its schema (an unconditional policy one `GRANT` short of that is reported as latent `info`, not as an exposure) — so if the role your application connects as is not listed, name it with `--role` and run again.

## The checks

Run `npx @rebasepro/rls-check --list-checks` for the catalog on your installed version.

| id | typical severity | confidence | what it looks for |
| --- | --- | --- | --- |
| `rls-disabled` | critical | certain | A table with RLS off that grants SELECT/INSERT/UPDATE/DELETE to a role an untrusted caller can reach, or a foreign table (which cannot have RLS) with such a grant. |
| `policy-always-true` | critical | certain | A permissive policy whose `USING` or `WITH CHECK` expression is always true. High when only an UPDATE policy's `WITH CHECK` is constant: `USING` still scopes which rows it touches, and the check lets them become anything. Downgraded to medium, and to heuristic, when `RESTRICTIVE` policies on the same command apply to every role it reaches. Info, titled *latent*, when the roles it names cannot reach the table yet (no privilege for the command, or no `USAGE` on the schema): one `GRANT` away from critical. |
| `view-bypasses-rls` | critical | certain | A view granted to an untrusted role that selects from an RLS-protected table and runs with its owner's privileges. Heuristic on servers before PG15, where `security_invoker` does not exist, and when the view's owner is itself subject to the base table's policies. |
| `policy-anonymous-tautology` | varies | heuristic | An `auth.uid() IS NOT NULL`-shaped policy: it separates signed-in from signed-out callers and scopes no rows. Critical when a signed-out caller still has a value there — Corabase's and PostgREST's sentinel id, or `auth.role()` / `auth.jwt()` on Supabase, which the anon key fills; low for `auth.uid()` on Supabase, which is NULL for a signed-out caller; medium where the scan cannot tell. |
| `policy-authenticated-tautology` | high | heuristic | The corrected form of the above — `auth.uid() IS NOT NULL AND auth.uid() <> 'anonymous'` — which excludes signed-out callers and still scopes no rows. Every account reads every row; with open registration that is everybody. Corabase's `policy.registered()` alone (which also excludes guests) is this shape too. So is a role test alone — `auth.role() = 'authenticated'`, or the `role` claim of `auth.jwt()` — reported at `policy-always-true`'s severity (critical), since it is `TO authenticated USING (true)` written as an expression. |
| `anonymous-write-allowed` | high | certain | A permissive INSERT/UPDATE/DELETE policy reachable without authentication whose check expression accepts any row, backed by a matching grant. A policy for a role that `anon` inherits counts. Heuristic on Corabase when only `rebase_user` reaches it: whether a signed-out caller runs as that role is the API's `AUTH_REQUIRE` setting, which the database cannot see. |
| `matview-bypasses-rls` | high | certain | A materialized view granted to an untrusted role whose defining query reads an RLS-protected table. Materialized views have no `security_invoker`. |
| `unqualified-column-in-subquery` | high | heuristic | A bare column name in an `EXISTS`/`IN` subquery that exists on both the inner relation and the policy's own table, so Postgres binds it to the inner one. Postgres stores it with every column qualified, so on a live database it is found as the inner column compared with itself (`m.org_id = m.org_id`). |
| `junction-table-unprotected` | high | heuristic | A table that is essentially two foreign keys pointing at RLS-protected tables, with no row-level security of its own. |
| `grant-to-public` | medium | certain | A table or foreign-table privilege granted to `PUBLIC`, which includes roles that do not exist yet. |
| `rls-enabled-no-policies` | medium | certain | RLS enabled and not a single policy defined, so the table denies everything. |
| `rls-enabled-not-forced` | medium | certain | RLS enabled without `FORCE`, so the owning role is exempt from its own policies. |
| `policy-role-unreachable` | medium | certain | Every policy on a table names roles that do not exist, cannot log in, and that no login role inherits. |
| `security-definer-mutable-search-path` | medium | certain | A `SECURITY DEFINER` routine that does not pin `search_path`, so the caller controls how its identifiers resolve. |
| `current-setting-throws` | low | heuristic | A policy calling `current_setting('x')` with one argument, which raises instead of returning `NULL` when the setting is unset. |

Ids are stable. They go into `--skip` lists and CI baselines, so a rename is treated as a breaking change.

## Usage

```
npx @rebasepro/rls-check [options]          # DATABASE_URL, POSTGRES_URL, then ./.env
npx @rebasepro/rls-check [connection-string] [options]

  --json                 Machine-readable ScanResult on stdout, and nothing else.
  --format <name>        text (default), json (the same as --json) or agent: one JSON
                         document for a coding agent, where every finding carries the
                         failing table and policy, the SQL that fixes it and the
                         equivalent rules for a Corabase table's rls. See "Agent output" below.
  --html <path>          Also write a self-contained HTML report to <path>. One file,
                         no network requests, safe to attach to a ticket.
  --schema <name>        Restrict the scan to a schema. Repeatable or comma-separated.
  --role <name>          Treat this role as one an untrusted caller arrives as, in
                         addition to anon, authenticated, web_anon and rebase_user.
                         A name that is not in pg_roles is an error, not a no-op.
                         Repeatable or comma-separated.
  --request-role <name>  The role a Corabase app on this database runs requests as, in
                         place of rebase_user (rls.requestRole). Without it, the roles
                         the database recorded in rebase.schema_meta are used, then
                         rebase_user. Repeatable or comma-separated.
  --fail-on <severity>   Exit 1 at or above this severity: info, low, medium, high,
                         critical, or none to never fail. Default: high.
  --only <id>            Run only these checks. Repeatable or comma-separated.
  --skip <id>            Skip these checks. Repeatable or comma-separated.
  --list-checks          Print the check catalog and exit.
  --timeout <ms>         Statement timeout for each catalog query. Default: 15000.
  --quiet                Findings only: no banner, no summary.
  --no-color             Disable ANSI colour. NO_COLOR and a non-TTY stdout are
                         honoured automatically; --color forces it back on.
  -h, --help             Show the help text.
  -v, --version          Print the version.
```

The connection string is taken from, in order:

1. the positional argument;
2. `$DATABASE_URL`;
3. `$POSTGRES_URL`;
4. `DATABASE_URL` (then `POSTGRES_URL`) in a `.env` file in the current directory.

The connection string never appears in the output — not in the report, not in an error, not in a log line. Host, port and database name are shown; the user and password are replaced with `***`.

If your password contains `/`, `?` or `#`, percent-encode it. Those three end the URL's authority section, so the split lands inside the credential — and rather than print fragments of a password, `rls-check` refuses the string and says so.

`@` and `:` need no encoding here: the userinfo is split at the **last** `@` and the user at the **first** `:`, which is what `pg` does too, so `postgresql://user:pa@ss@host:5432/db` connects to `host` with the password `pa@ss`. Encoding them anyway is never wrong.

## Exit codes

| code | meaning |
| --- | --- |
| `0` | Clean, or nothing at or above `--fail-on`. |
| `1` | Findings at or above `--fail-on`. |
| `2` | The scan did not run: bad arguments, connection refused, authentication failed, timeout. Or it was incomplete: a catalogue read failed or a check crashed (`diagnostics.degraded`). This holds even with `--fail-on none`, since an incomplete scan has no verdict. |

`1` and `2` are never conflated. A pipeline that reads a DNS failure as a clean bill of health is worse than no tool at all.

## In CI

```yaml
name: rls
on: [push, pull_request]

jobs:
  rls-check:
    runs-on: ubuntu-latest
    steps:
      - name: Audit row-level security
        run: npx --yes @rebasepro/rls-check --fail-on high --no-color
        env:
          DATABASE_URL: ${{ secrets.DATABASE_URL }}
```

Tighten the gate as you clean up (`--fail-on medium`, then `low`), or hold a line while you work through a backlog:

```yaml
        run: npx --yes @rebasepro/rls-check --fail-on high --skip rls-enabled-not-forced
```

To keep the machine-readable result as an artifact:

```yaml
        run: npx --yes @rebasepro/rls-check --json > rls-report.json
```

### On a Corabase database, change the rule, not the policy

Every policy on a Corabase deployment is compiled from a table's `rls` (a `defineTable` in `backend/schema/`), and the runtime re-applies them on every boot — it drops each generated policy and creates it again from the definition. SQL run against one of them survives exactly until the next restart, so `rls-check` recognises those policies (a `<table>_<operation>_<hash>` name, or a call to `rebase.uid()` / `rebase.roles()` in the expression) and prescribes the rule instead: edit the table's `rls` under `backend/schema/`, or `defaultRls` in `backend/schema/index.ts` when the table says `rls: "inherit"`, then redeploy. A policy you wrote by hand in a migration is untouched by this, and its fix is still the SQL.

A stock Corabase scaffold reports three `policy-always-true` criticals on its first scan — `posts`, `authors` and `tags` inherit a `{ operation: "select", access: "public" }` rule — so decide whether to replace those rules or to `--skip policy-always-true` before you make this a gate.

## JSON output

`--json` writes a single `ScanResult` object to stdout and nothing else. Errors still go to stderr.

```json
{
  "scannedAt": "2026-09-05T09:14:02.881Z",
  "database": {
    "host": "db.hjklqwertyuiop.supabase.co",
    "name": "postgres"
  },
  "serverVersion": "PostgreSQL 15.8 on aarch64-unknown-linux-gnu",
  "platform": "supabase",
  "scannerIsPrivileged": true,
  "exposedRoles": [
    "PUBLIC",
    "anon",
    "authenticated"
  ],
  "stats": {
    "schemas": 1,
    "tables": 1,
    "policies": 0,
    "tablesWithoutRls": 1,
    "checksRun": 15
  },
  "findings": [
    {
      "id": "rls-disabled",
      "severity": "critical",
      "confidence": "certain",
      "title": "public.profiles has row-level security disabled and is granted to anon",
      "target": {
        "schema": "public",
        "table": "profiles"
      },
      "detail": "Row-level security is not enabled on this table, so Postgres applies no per-row filter at all — policies, if any exist, are never consulted. anon holds DELETE, INSERT, SELECT and UPDATE on it.",
      "impact": "If this table is reachable over an API that connects as anon, a caller can read every row and delete, insert and update any row, with no tenant or owner scoping.",
      "fix": "ALTER TABLE \"public\".\"profiles\" ENABLE ROW LEVEL SECURITY;\n-- Enabling RLS with no policies denies every row to everyone but the owner,\n-- so add the policy you intend in the same migration, for example:\n-- CREATE POLICY \"profiles_owner_select\" ON \"public\".\"profiles\"\n--     FOR SELECT TO \"anon\" USING (user_id = auth.uid());",
      "docs": "https://corabase.dev/docs/rls-check#rls-disabled"
    }
  ],
  "diagnostics": {
    "tlsVerificationDisabled": false,
    "excludedSchemas": [
      {
        "schema": "auth",
        "reason": "platform"
      },
      {
        "schema": "information_schema",
        "reason": "system"
      },
      {
        "schema": "pg_catalog",
        "reason": "system"
      },
      {
        "schema": "pg_toast",
        "reason": "system"
      },
      {
        "schema": "storage",
        "reason": "platform"
      }
    ],
    "degraded": [],
    "unrecognizedGrantees": [],
    "scanningAsExposedRole": null
  }
}
```

Findings are sorted worst-first and then by schema, object and id, so two scans of an unchanged database produce an identical file.

`exposedRoles` and `diagnostics` are part of the contract, not decoration. A check that calls a table exposed does so only when one of the exposed roles can reach it, and `diagnostics.degraded` is how a consumer tells "nothing was wrong" from "the scan could not look" — `findings: []` without both is half an answer.

## Agent output

`--format agent` is for a coding agent that runs `npx @rebasepro/rls-check` against the database it is building and then fixes what it finds. It writes one JSON document to stdout and nothing else; the exit code is the same as for any other format.

```bash
npx @rebasepro/rls-check --format agent
```

Every finding names the check id (one of the fifteen `--list-checks` prints) and the failing object, and carries a `remediation` built for that check id:

```jsonc
{
  "key": "rls-disabled:public.todos",          // stable across runs
  "checkId": "rls-disabled",
  "severity": "critical",
  "confidence": "certain",
  "failsRun": true,                            // at or above --fail-on
  "target": { "schema": "public", "table": "todos", "policy": null, "view": null, "routine": null, "column": null },
  "title": "public.todos has row-level security disabled and is granted to anon",
  "detail": "…", "impact": "…", "docs": "https://corabase.dev/docs/rls-check#rls-disabled",
  "remediation": {
    "summary": "Enable row-level security on public.todos and add a policy that limits every row to its owner.",
    "apply": "sql",
    "sql": "ALTER TABLE \"public\".\"todos\" ENABLE ROW LEVEL SECURITY;\nCREATE POLICY \"todos_owner\" ON \"public\".\"todos\"\n    FOR ALL\n    USING (\"user_id\" = auth.uid())\n    WITH CHECK (\"user_id\" = auth.uid());",
    "placeholders": [],
    "alternatives": [{ "summary": "If API callers should not reach this table at all, revoke their privileges instead.", "sql": "REVOKE SELECT, INSERT ON \"public\".\"todos\" FROM \"anon\";" }],
    "caveats": ["With row-level security on, every role that neither owns the table nor holds BYPASSRLS sees only the rows a policy admits — …"],
    "rebase": {
      "applicable": true,
      "rls": "[\n    { operation: \"all\", ownerField: \"user_id\" }\n]",
      "snippet": "defineTable(\"todos\", {\n    // …columns, relations and the rest stay as they are…\n    rls: [ … ]\n});",
      "note": "Corabase enables row-level security on every table it declares and compiles each rule into a policy … `ownerField` compiles to `<column>::text = rebase.uid()` …"
    }
  }
}
```

What the fields promise:

- **`apply`** says where the fix belongs. `sql`: run `remediation.sql` as a migration. `rebase-config`: the policy is compiled by Corabase from a table's `rls` and re-made on every boot, so `sql` is `null` and the rule in `rebase.snippet` is what to change. `manual`: no statement can be written without a decision only a person can make, and `summary` names it.
- **`sql`** is statements only — no comments to interpret — and is written per check: the table's own owner column (compared as uuid or text, whichever its type allows), the grants that actually reach the exposed roles, the policy's own expression with only the flagged clause rewritten. Applying it clears the finding it is attached to; the test suite holds every check to that against a real PostgreSQL.
- **`placeholders`** lists the tokens the catalog cannot fill — `<owner_column>` on a table with no column that looks like an owner, `<app_role>` for the role your application connects as. Replace them before running `sql`.
- **`alternatives`** are fixes for a different intent ("nobody should reach this table at all"), not a second step.
- **`rebase`** is the same fix as `defineTable("todos", { rls: [...] })` in `backend/schema/`. The rules are type-checked against `SecurityRule` from `@rebasepro/types` in this package's tests. Where `rls` cannot express the fix — grants, views, functions, `FORCE` — `applicable` is `false`, the rules are `null`, and `note` says what Corabase does instead.

Around the findings, the document carries the verdict (`exitCode`, `reason`, `failOn`), `complete` (false when a catalogue read or a check failed), `notes` (the same caveats the text report prints, such as a role to name with `--role`), `diagnostics` and `howToApply`, a paragraph an agent can read as instructions. Every key is always present, with `null` for an absent object, and `formatVersion` changes only when a key is renamed or removed (2 since `rebase.securityRules` became `rebase.rls`). `--json` is unchanged.

## What this tool does not do

Being clear about this is the point of the tool. It is a **static audit of the catalog**, not a penetration test.

- **It does not execute queries as other roles.** It never connects as `anon`, never sets a JWT claim, and never tries to read a row it should not be able to read. Everything it reports is inferred from what the catalogs say, not observed.
- **It cannot prove a policy is correct.** Deciding whether `owner_id = auth.uid()` is the right rule for your application requires knowing your application. `rls-check` can only tell you that certain *shapes* are wrong — a policy that is always true, a view that runs as its owner, a table with RLS switched off.
- **A clean report is not a security certification.** It means these fifteen checks found nothing. It does not mean your authorization model is sound, your API layer enforces what it should, or your data is safe.
- **It recognises app roles by name, and yours may not be one of them.** A check calls a table exposed only when a role an untrusted caller can arrive as holds privileges on it and `USAGE` on its schema. Out of the box that means `PUBLIC`, Supabase's `anon` and `authenticated`, PostgREST's `web_anon`, and Corabase's request role — `rebase_user`, or the role a Corabase boot recorded in `rebase.schema_meta`, or the one you name with `--request-role`. If your application connects as `app_user`, `api` or anything else, name it — `--role app_user` — or the checks have nothing to gate on. A scan that finds a write-holding role it cannot account for says so in a `Note` rather than printing a clean report.
- **It does not model your API layer.** Whether a table is actually reachable depends on PostgREST, your server, or your gateway. Findings say "if this table is exposed over an API" when reachability depends on something outside the database — believe that qualifier.
- **It does not see what your connection sees.** Almost every connection string handed to a tool like this belongs to a superuser or a table owner, which RLS cannot constrain. That is what lets it read the true catalog; it also means the findings describe what *other* roles get. The report says so, prominently, every time it applies.
- **Heuristic checks produce false positives by design.** Junction-table inference and unqualified-column detection match a shape, not a proof. They are reported in a separate section for exactly that reason.
- **It does not change anything.** No `ALTER`, no `SET`, no temporary objects, no `pg_stat_statements` reset. The `fix` blocks are text for you to read, review and run yourself.

## Programmatic use

```ts
import { scan, exceedsThreshold } from "@rebasepro/rls-check";

const result = await scan({
    connectionString: process.env.DATABASE_URL!,
    schemas: ["public"],
    skip: ["rls-enabled-not-forced"]
});

if (exceedsThreshold(result.findings, "high")) {
    throw new Error(`${result.findings.length} RLS findings`);
}
```

`scanWithSnapshot()` returns the snapshot beside the result, which is what `renderAgentReport()` and `remediationFor()` need. `introspect()`, `runChecks()`, `renderReport()` and `renderJson()` are exported too, if you would rather assemble the pipeline yourself. The checks are pure functions of a `DbSnapshot`, so they are straightforward to test against a schema you construct by hand.

## Requirements

Node 22.22.0 or newer (`engines: >=22.22.0`), and a PostgreSQL server the machine can reach. The only runtime dependency is [`pg`](https://www.npmjs.com/package/pg) — deliberately, because this package gets pointed at production databases by people who have never heard of us, and the install should be small enough to read in full before running it.

Tested against PostgreSQL 12 through 18. On servers older than 15 the `security_invoker` view option does not exist, and `view-bypasses-rls` reports as a heuristic rather than a certainty.

---

MIT licensed. Built and maintained by the team behind [Corabase](https://corabase.dev), a Postgres-backed application backend — it is free, it is not a trial, and it does not need Corabase to be useful. Issues and check suggestions: [github.com/rebasepro/rebase](https://github.com/rebasepro/rebase).
