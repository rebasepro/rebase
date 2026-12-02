---
title: MCP tool reference
sidebar_label: MCP tool reference
description: Every tool the Corabase MCP server registers, by group — what each one needs and does, and which ones the loopback gate refuses against a non-local project.
---

The tools [`@corabase/mcp`](/docs/ai/mcp) offers an assistant. How it connects,
which credential it holds and how the [loopback gate](/docs/ai/mcp#the-loopback-gate)
decides what ⚠ means are on the [MCP server](/docs/ai/mcp) page.

53 tools, in ten groups. Tools marked ⚠ are refused against non-local targets
unless you opt out.

Every tool outside the project registry group, `corabase_cloud_projects_list`,
`corabase_cloud_provision` and `corabase_dev_logs` also takes an optional `project`
(a registered name, or a Cloud slug or id), checked against the session
directory's Cloud link before it runs. See
[Which project a call acts on](/docs/ai/mcp#which-project-a-call-acts-on).

## Schema & database (13)

Spawn the Corabase CLI in the active project directory.

| Tool | Required | Description |
|---|---|---|
| `corabase_schema_generate` | — | Generate the Drizzle schema from the tables in `backend/schema` |
| `corabase_db_push` ⚠ | — | Apply the schema directly to the database (dev shortcut) |
| `corabase_schema_introspect` | — | Write a `defineTable` into `backend/schema` for each table the live database holds |
| `corabase_db_generate` | — | Generate SQL migration files from schema changes |
| `corabase_db_migrate` ⚠ | — | Run all pending SQL migrations |
| `corabase_generate_sdk` | — | Generate the fully-typed TypeScript SDK |
| `corabase_doctor` | — | Detect drift between the tables in `backend/schema`, the generated schema and the live database |
| `corabase_db_branch_create` ⚠ | `name` | Create a database branch (admins only) |
| `corabase_db_branch_list` | — | List database branches (admins only) |
| `corabase_db_branch_delete` ⚠ | `name` | Delete a database branch (admins only) |
| `corabase_db_branch_info` | `name` | Branch information and status (admins only) |
| `corabase_db_branch_diff` | `name` | What a branch changed against the database it was made from — schema, policies and rows, with conflicts; changes neither (admins only) |
| `corabase_db_branch_switch` | — | Point this checkout at a branch, or back at the main database (admins only) |

## Schema planning (1)

Asks the backend what a change would do, over `POST /api/admin/schema/plan`. No
CLI, and nothing written to disk — it works on the managed development database,
which the Atlas-backed commands cannot.

| Tool | Required | Description |
|---|---|---|
| `corabase_schema_plan` | `patches` | The SQL a list of `TablePatch` edits would run, and which statements destroy data — see [Live schema editing](/docs/backend/live-schema-editing/#the-edits-tablepatch) |

## Rows (5)

The same names the remote `/mcp` uses; they were `list_documents`, `get_document`, `create_document`, `update_document` and `delete_document`, with a `collection` argument.

| Tool | Required | Description |
|---|---|---|
| `query_table` | `table` | Read rows, with optional `limit`, `offset`, `orderBy`, `where`, as `data.table(name).find()` does |
| `get_row` | `table`, `id` | Fetch a single row by ID |
| `create_row` ⚠ | `table`, `data` | Create a row |
| `update_row` ⚠ | `table`, `id`, `data` | Update a row; only the columns given are touched |
| `delete_row` ⚠ | `table`, `id` | Delete a row |

## Users & roles (6)

| Tool | Required | Description |
|---|---|---|
| `list_users` | — | List all users, including roles |
| `create_user` ⚠ | `email` | Create a user (optional `displayName`, `password`, `roles`) |
| `update_user` ⚠ | `uid` | Update email, display name or roles |
| `delete_user` ⚠ | `uid` | Delete a user |
| `list_roles` | — | List defined roles |
| `corabase_auth_reset_password` ⚠ | `email` | Reset a password via the admin API |

`create_user` and `update_user` both accept `roles`, so either can mint an
admin. That is why they are gated rather than treated as merely "additive".

## Storage (3)

| Tool | Required | Description |
|---|---|---|
| `storage_list_objects` | — | List stored objects |
| `storage_get_download_url` | `key` | A temporary signed download URL and its expiry — not object metadata |
| `storage_delete_object` ⚠ | `key` | Delete an object |

`storage_get_download_url` is classified as a read because it does not change the
environment — but the signed URL it mints is a bearer capability that outlives
the tool call.

## Cron (5)

| Tool | Required | Description |
|---|---|---|
| `cron_list_jobs` | — | List scheduled jobs and their status |
| `cron_get_job` | `jobId` | Job details |
| `cron_get_job_logs` | `jobId` | Execution logs |
| `cron_trigger_job` ⚠ | `jobId` | Run a job immediately |
| `cron_toggle_job` ⚠ | `jobId`, `enabled` | Enable or disable a job |

`cron_toggle_job` can silently disable a backup or a billing job — a change with
no error and no output until something is missing later.

## Functions (1)

| Tool | Required | Description |
|---|---|---|
| `invoke_function` ⚠ | `name` | Invoke a [custom function](/docs/backend/custom-functions) with any method and payload |

This calls code the MCP server has never seen, with a method and body the model
chose. Its blast radius is whatever your functions do.

## Dev server (3)

| Tool | Required | Description |
|---|---|---|
| `corabase_dev_start` | — | Start the dev server; returns immediately |
| `corabase_dev_logs` | — | Read recent output (default 50 lines, 500-line buffer) |
| `corabase_dev_stop` | — | Stop the dev server |

## Project registry (7)

| Tool | Required | Description |
|---|---|---|
| `corabase_project_list` | — | List registered projects and show the active one |
| `corabase_project_switch` | `name` | Change the active project |
| `corabase_project_add` | `name` | Register a project (optional `projectDir`, `baseUrl`, `token`) |
| `corabase_project_remove` | `name` | Remove a project (the default project cannot be removed) |
| `corabase_project_current` | — | Show the active project and its auth status |
| `corabase_project_status` | — | Health-check the active backend |
| `corabase_project_use_cloud` | `project` | Target a Corabase Cloud project of the signed-in account by id, slug or name, through the console's Studio proxy |

`corabase_project_switch` is not gated, because it retargets everything else
rather than acting on a target itself. An assistant can therefore switch to a
remote project without tripping the gate — it just cannot then run a destructive
tool there. `corabase_project_use_cloud` is the same kind of switch: it points the
data and admin tools at a production project, where reads work and the gate
refuses writes.

## Corabase Cloud (9)

Spawn `cora cloud … --json` in the active project directory, against the
project it is linked to, with the CLI's own credential. See
[Corabase Cloud](/docs/ai/mcp#corabase-cloud) for what they act on and why none of
them is gated.

| Tool | Required | Description |
|---|---|---|
| `corabase_cloud_provision` | — | A live backend with no account (`cora cloud init --claim`): the live URL, the admin URL and a claim URL (`name`, `deploy`, `confirm`). Without `confirm: true` it only says what it would do |
| `corabase_cloud_status` | — | The linked project's URL, status, last deploy, runtime, database, storage, and its claim URL while unclaimed |
| `corabase_cloud_deploy` | — | Deploy and follow it to the end (`app`, `bundle`, `message`, `wait`, `timeoutSeconds`, `preview`, `previewName`, `confirm`). A production deploy without `confirm: true` only says what it would do |
| `corabase_cloud_logs` | — | One snapshot of the runtime log, or the latest build log (`source`, `since`, `tail`, `grep`, `level`, `previous`, `preview`). Never follows |
| `corabase_cloud_env_list` | — | Variable keys, never values (`preview`) |
| `corabase_cloud_env_set` | `key`, `value` | Set one variable; the value goes through stdin and is never returned (`secret`, `preview`, `confirm`). In production, without `confirm: true` it only says what it would do |
| `corabase_cloud_deployments_list` | — | Recent deployments, and which ones can be rolled back to (`limit`) |
| `corabase_cloud_projects_list` | — | Every project the signed-in account can reach, across all its organizations |
| `corabase_cloud_rollback` | — | Put a previous successful deployment back into service (`deploymentId`, `confirm`). Without `confirm: true` it only says what it would do |

`corabase_cloud_provision` creates a project and links this directory. It never
reads the active project's `baseUrl`, so the gate does not check it; the CLI
refuses it in a directory that is already linked.
