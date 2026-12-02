---
title: Schema as Code
sidebar_label: Schema as Code
description: How Corabase uses the TypeScript tables in backend/schema as the single source of truth for your database schema, API, SDK and admin panel.
---

## The Core Idea

In Corabase, the **tables you declare with `defineTable` in `backend/schema/` are the single source of truth**. From them, Corabase generates:

- **PostgreSQL tables** via Drizzle ORM schema generation
- **RLS policies** — Row Level Security in Postgres, from each table's required `rls`
- **REST API** endpoints with filtering, sorting, and pagination, and realtime and MCP
- **Typed SDK** — type-safe data operations
- **The admin panel's defaults** — forms, lists, validation and field types, rendered from the table descriptors the backend serves at `GET /api/schema/tables`; what the panel shows beyond them lives in `frontend/src/cms/`

This means your schema is:
- **Version controlled** — every change is a git commit
- **Type-safe** — TypeScript catches errors at compile time
- **Reviewable** — schema changes go through pull requests
- **Portable** — the same definition is read by the backend, the CLI, the SDK generator and, as types, the frontend

## Editing the Files Through the API

The table files can also be edited over HTTP. Studio's RLS editor saves a
table's policies this way, and a script or an agent holding the scope can change
a table the same way. The edit travels as a `TablePatch`, and the server uses
[ts-morph](https://ts-morph.com/) to parse the table's file in `backend/schema/`
as an AST:

1. It finds the code the patch names — a column in the `columns` block, a relation, one rule of `rls`
2. It inserts or rewrites only that code, such as one `col.*` builder
3. **All existing code, hooks, and custom logic are preserved untouched**; an edit that would reach into code it does not rewrite is refused
4. The file is saved, triggering hot reload

`/api/admin/schema-editor/*` writes the file and nothing else, on your machine
in development. [Live schema editing](/docs/backend/live-schema-editing/)
(`/api/admin/schema/*`) commits the same edit to your repository, then applies
the DDL; it lists the edits and what the server refuses. How a table *looks* in
the panel is not part of either: labels, icons and views are saved as the
panel's preferences or written in `frontend/src/cms/`.

Either way, the result is the TypeScript a developer would write by hand, in a
file you review and commit.

## Schema Generation Pipeline

Your tables are read once and emitted twice — as a Drizzle schema the
running server queries through, and as SQL that describes the database you meant
to have. It is the SQL that the database is brought into line with, by
[Atlas](https://atlasgo.io), which diffs your desired schema against the live one
and plans the change:

```
                      Tables (backend/schema)
                                  │
            ┌─────────────────────┴─────────────────────┐
            ▼                                           ▼
   cora schema generate                   (db push and db generate write
            │                               the SQL below on every run, into
            ▼                               .corabase/sql/, which is not committed)
  backend/src/schema.generated.ts                       │
  the Drizzle schema the runtime                        ▼
  reads and writes rows through             schema.sql              ← Atlas's desired state
                                            policies.sql            ← RLS, applied separately
                                            search.sql, vector.sql, ← Atlas cannot manage these
                                            triggers.sql
                                                        │
                                          ┌─────────────┴─────────────┐
                                          ▼                           ▼
                                   cora db push              cora db generate
                                   Atlas plans the diff        Atlas writes the diff
                                   and applies it now          to drizzle/migrations/
                                          │                           │
                                          │                           ▼
                                          │                    cora db migrate
                                          │                    applies them in order
                                          └─────────────┬─────────────┘
                                                        ▼
                                                  PostgreSQL
```

`db push` is the development loop; `db generate` + `db migrate` is the
reviewable one, and the one to use in production. Both go through the same
generated SQL, so they cannot disagree about what your tables mean, and
both write it afresh from the tables before reading it, so there is no copy
in your repository to fall behind. The migrations are what you commit. See
[Schema Generation](/docs/cli/schema) for every flag.

### Example

Given this table:

<!-- schema-sample: table -->
```ts
import { defineTable, col, sql } from "@corabase/server/schema";

export const products = defineTable("products", {
    columns: {
        id: col.text().primaryKey().default(sql`gen_random_uuid()::text`),
        name: col.text().notNull(),
        price: col.numeric(),
        active: col.boolean().default(true),
        createdAt: col.timestamp({ withTimezone: true }).onCreateNow()
    },
    rls: "admin-only"
});
```

Corabase generates this Drizzle schema — the whole file, default policies and
all:

<!-- schema-sample: drizzle -->
```typescript
// schema.generated.ts
// This file is auto-generated by the Corabase Drizzle generator. Do not edit manually.

import { boolean, numeric, pgPolicy, pgTable, text, timestamp } from 'drizzle-orm/pg-core';
import { relations as drizzleRelations, sql } from 'drizzle-orm';


export const products = pgTable("products", {
    name: text("name").notNull(),
    price: numeric("price"),
    active: boolean("active").default(sql`TRUE`),
    createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).default(sql`now()`),
    id: text("id").primaryKey().default(sql`gen_random_uuid()::text`)
}, (table) => ([
    pgPolicy("products_default_admin_read", { as: "permissive", for: "select", to: ["cora_admin"], using: sql`(SELECT (cora.uid() IS NULL) OR (string_to_array(cora.roles(), ',') && ARRAY['admin']))` }),
    pgPolicy("products_default_admin_write_insert", { as: "permissive", for: "insert", to: ["cora_admin"], withCheck: sql`(SELECT (cora.uid() IS NULL) OR (string_to_array(cora.roles(), ',') && ARRAY['admin']))` }),
    pgPolicy("products_default_admin_write_update", { as: "permissive", for: "update", to: ["cora_admin"], using: sql`(SELECT (cora.uid() IS NULL) OR (string_to_array(cora.roles(), ',') && ARRAY['admin']))`, withCheck: sql`(SELECT (cora.uid() IS NULL) OR (string_to_array(cora.roles(), ',') && ARRAY['admin']))` }),
    pgPolicy("products_default_admin_write_delete", { as: "permissive", for: "delete", to: ["cora_admin"], using: sql`(SELECT (cora.uid() IS NULL) OR (string_to_array(cora.roles(), ',') && ARRAY['admin']))` }),
])).enableRLS();

export const tables = { products };
export const enums = {  };
export const relations = {  };
```

Three things in there are worth reading twice. The `id` column: the database
fills it with a uuid (`gen_random_uuid()::text`), so a row created from the
admin panel, the REST API or the SDK needs no key of its own, and a key you do
send is used as given. The `pgPolicy` block: `rls: "admin-only"` enables row
level security and generates only the baseline policies, which keep the trusted
server context and the `admin` role able to read it — and nobody else; see
[Row-level security](/docs/collections/security-rules). And `active`, which
carries the `.default(true)` you wrote as a **column** default: a literal
default compiles to a real `DEFAULT`, so a row inserted by the REST API, a seed
script or `psql` gets it too, not only one typed into the admin panel.

And this SQL, which is what Atlas is handed as the desired state:

<!-- schema-sample: sql -->
```sql
-- This file is auto-generated by the Corabase DDL generator. Do not edit manually.

CREATE SCHEMA IF NOT EXISTS "cora";
CREATE SCHEMA IF NOT EXISTS "corabase";

CREATE TABLE "public"."products" (
  "id" TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  "name" TEXT NOT NULL,
  "price" NUMERIC,
  "active" BOOLEAN DEFAULT TRUE,
  "created_at" TIMESTAMP WITH TIME ZONE DEFAULT now()
);
```

Policies, search columns, vector indexes and `updated_at` triggers are written to
files of their own and applied by the CLI in their own right — Atlas manages
none of the four.

## Safety & Unmapped Database Objects

<span class="since-badge" data-since="0.42">Since 0.42</span> When Corabase updates the database schema, it maps the tables you declare to database tables. To ensure that **unmapped database objects (e.g., tables, views, enums) are never dropped or modified**, Corabase implements several layers of safety:

1. **Unmapped Table Exclusion**: Before every push, the CLI lists every table and view in the database and hands Atlas an `--exclude` for each one that no declared table (or a declared table's junction) maps to, so Atlas never plans a change to it. If the database cannot be read, the push aborts rather than run with a partial list.
2. **Schemas You Do Not Declare**: The `cora` schema (RLS helper functions, and the views that keep `cora.<table>` answering), the `corabase` schema (auth tables, Atlas's revision table) unless you declare a table there — then it is excluded object by object, the framework's own tables by name — any `auth` schema, and every other schema no declared table lives in — another application's, or a Supabase database's `storage`, `realtime` and `extensions` — are excluded whole, so a push can never plan a `DROP SCHEMA … CASCADE`. An enum (or domain) type an unmapped table's column uses is excluded with it, unless a declared table uses it too.
3. **Objects Atlas Cannot Model**: Search columns, vector indexes and triggers are excluded from Atlas too, and applied from their own generated files.
4. **Destructive-Change Gate**: `cora db push` dry-runs the plan first. A statement that destroys data — a dropped column or table, a lossy type change — stops the push: in a terminal it asks you to type `yes`, and without one (CI, scripts, agents) it refuses unless you pass `--allow-destructive`.
5. **Index Ownership by Name**: Indexes are the one object that lives *on* a mapped table, so table filtering cannot protect them — and a push used to plan `DROP INDEX` for any index missing from the desired state, which meant every hand-written one. Corabase now names the indexes it generates `<table>_<columns>_ix_<7 hex>` (`_ux_` when unique), a shape no other namer here produces, and excludes everything else from the diff by name. An index you wrote by hand, or that came in through introspection, is never touched; a declaration you delete still drops, which is the intent. See **[Indexes](/docs/backend/indexes)**.

## Next Steps

- **[Tables](/docs/schema/)** — Every `defineTable` option
- **[Columns](/docs/schema/columns/)** — Detailed column type mappings
- **[Indexes](/docs/backend/indexes)** — Declaring the indexes your queries need
