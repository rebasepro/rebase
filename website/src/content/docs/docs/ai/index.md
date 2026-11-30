---
title: AI & Agents
sidebar_label: Overview
description: What Corabase ships for AI coding assistants and autonomous agents — an MCP server, project-local agent skills, scaffolded instruction files, and the credential model that decides what an agent can actually reach.
---

**To use Claude with your Corabase projects, add the [Corabase connector](/docs/ai/rebase-connector/).**
In Claude, open **Settings → Connectors → Add custom connector**, enter
`https://app.corabase.dev/mcp`, and sign in with your Corabase account. Your Corabase
Cloud projects are there at once; add each self-hosted server once with
`corabase cloud connect https://your-app.com`. One connector reaches all of them.

Beyond that, Corabase ships five separate things for AI assistants, and they solve
different problems. It is worth knowing which one you are reaching for:

| | What it is | Who consumes it |
|---|---|---|
| [**Corabase connector**](/docs/ai/rebase-connector) | One hosted MCP connector at `app.corabase.dev/mcp` for every project you run, on Corabase Cloud or self-hosted: data, schema, cron, and on Cloud deploys, env and logs | Claude on the web, desktop and mobile, as you |
| [**MCP server**](/docs/ai/mcp) | A stdio Model Context Protocol server with 53 tools over your schema, data, users, storage, cron, dev server and Corabase Cloud project | An assistant, at runtime |
| [**Agent skills**](/docs/ai/skills) | 24 Markdown skill files written into your repo by `corabase skills install` | An assistant, as reference material |
| [**Instruction files**](/docs/ai/instruction-files) | `ai-instructions.md` plus per-assistant pointer files, written by `corabase init` | An assistant, as always-on rules |
| [**API keys**](/docs/backend/api-keys) | Machine credentials holding [scopes](/docs/backend/roles-and-scopes), per table and per operation | Anything calling the HTTP API |

The first four are about giving an assistant *knowledge* and *tools*. The
fifth is the only one that decides what it may actually do.

## The part that matters: what an agent may touch

An agent with tools over your database is an ordinary API caller that happens to
decide its own next request. Corabase does not try to constrain it with
instructions — a prompt is not an access-control mechanism, and an agent that
reads your rows is reading text that somebody else may have written. The
constraint has to live below the agent, in the credential it carries.

Corabase gives that credential two independent gates:

1. **The key's scopes.** Declared per operation *and*, when you want, per
   table: `data:read:articles`, `data:write:articles`. `data:delete` is
   separate from `data:write`, which is usually the one you want to withhold
   from an agent that is otherwise allowed to edit.
2. **Row-Level Security.** API keys do not bypass RLS. A key connects as the
   `rebase_user` Postgres role like any other caller, so your policies still
   decide which rows come back.

Both must allow a request. Neither is a substitute for the other, and the second
one is the reason a key holding `data:read` on every table can still return
an empty result set.

A point that catches people: a table's `access: "public"` widens **which
rows a caller may see**, not **who may call**. It is a statement about row
visibility, not about authentication. Granting it does not give a key a scope,
and withholding it does not stop one.

The mechanics — creating keys, choosing scopes, rotation, expiry, rate
limits — are covered in [API keys](/docs/backend/api-keys).
Do not skip [Security Rules (RLS)](/docs/collections/security-rules) on the way
past; the second gate is only as good as the policies you wrote.

:::caution[The MCP server does not default to a scoped key]
The two-gate model above describes what an API key does. It is **not** what
`@corabase/mcp` uses unless you configure it to. Left alone, the MCP server
authenticates with your dev server's **service key** — an unscoped admin
credential that satisfies the default admin policies on every table. See
[What the MCP server can reach](/docs/ai/mcp#what-the-server-can-reach)
before you point an assistant at anything you care about.
:::

## Vector search

Corabase has a first-class `vector` property type on Postgres and a
`.vectorSearch()` query method with `cosine`, `l2` and `inner_product` distance.
It is already documented, in two places rather than one:

- [Querying Data → Vector Search](/docs/sdk/aggregates-and-search#vector-search) — the SDK
  method, the `_distance` field it adds to each row, and the caveats
- [REST API → Vector Search](/docs/backend/api#vector-search) — the
  `vector_search`, `vector`, `vector_distance` and `vector_threshold` query
  parameters

Three things to know before designing around it. **Corabase stores and searches
embeddings; it does not compute them** — there is no embedding provider, model
setting or API key anywhere in Corabase, so producing the vectors is your job.
**pgvector is a prerequisite, and installing it is opt-in.**
`database({ extensions: ["vector"] })` in `backend/resources.ts` lets `corabase db
push` and the boot schema-ensure run `CREATE EXTENSION IF NOT EXISTS vector` for
you; without it they create the column and leave the extension to you. Either
way the server needs an image carrying the library and a role allowed to install
it. And **every vector column gets an HNSW index for
cosine distance**, because cosine is what `vectorSearch` measures with unless
you pass `distance` — an index serves exactly one operator. Tune it, or turn it
off, on the property: see [The index](/docs/sdk/aggregates-and-search#the-index).

Vector queries also cannot be subscribed to; `.vectorSearch(...).listen()` is
refused with `VECTOR_SEARCH_NOT_LIVE`.

For lexical search — ranked full-text over the fields you name, including JSONB
and array content — see [Search](/docs/backend/search). It is a different
mechanism and the two do not interact.

## Where to go next

- [Corabase connector](/docs/ai/rebase-connector) — Claude, connected to every project you run
- [MCP Server](/docs/ai/mcp) — connect Claude Code, Cursor or any MCP client
- [Agent Skills](/docs/ai/skills) — `corabase skills install` and the 24 skills
- [AI Instruction Files](/docs/ai/instruction-files) — the scaffolded rules pattern
