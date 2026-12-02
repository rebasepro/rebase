/**
 * Table Classification
 *
 * Shared constants and pure functions for classifying database tables.
 * Used by both the server-side PostgresBackendDriver and the Studio RLS editor.
 */

import { CORABASE_FUNCTION_SCHEMA, frameworkTableSchema, LEGACY_CORABASE_SCHEMA } from "@corabase/types";
import { CORABASE_INTERNAL_TABLES } from "./util/internal-tables";

/** Possible categories a database table can belong to. */
export type TableCategory = "corabase-internal" | "junction" | "user";

/**
 * Schemas that are always considered Corabase-internal: `cora` (the SQL helper
 * functions, and the views that keep `cora.<table>` answering), `rebase` (the
 * pre-0.40 compatibility schema) and `auth`.
 */
export const CORABASE_INTERNAL_SCHEMAS: readonly string[] = [CORABASE_FUNCTION_SCHEMA, LEGACY_CORABASE_SCHEMA, "auth"];

/**
 * Table-name prefixes that mark a table as Corabase-internal regardless of
 * schema. `_rebase_` is what releases before the framework had a schema named their
 * tables in `public`; a database that still has one keeps it out of the user's tables.
 */
export const CORABASE_INTERNAL_PREFIXES: readonly string[] = [
  "_rebase_",
  "_auth_",
  "drizzle_",
];

/**
 * Synchronously classify a table based on naming conventions.
 *
 * @param tableName  - The unqualified name of the table.
 * @param schemaName - The schema the table belongs to (e.g. `"public"`, `"corabase"`).
 * @returns `"corabase-internal"` when the table belongs to a reserved schema or
 *          carries a reserved prefix; `"user"` otherwise.
 *
 * @remarks
 * Junction-table detection requires an async database query and is therefore
 * **not** handled by this function. Use {@link detectJunctionTables} to obtain
 * the set of junction tables, then reclassify as needed.
 */
/**
 * The rest of the tables Corabase creates in `corabase`, which classification
 * needs and the privilege revoke must not have.
 *
 * Kept off {@link CORABASE_INTERNAL_TABLES} on purpose: the boot's revoke
 * sweep applies that list, unqualified, to every schema a project uses, and
 * `roles`, `webhooks` or `push_subscriptions` in a project's own schema are its
 * data. These stores revoke on their own `corabase` tables where they need to
 * (`catalog-ddl.ts` for the catalog). Here the names only decide within
 * `corabase`, which is the one schema where they are always Corabase's.
 *
 * `test/table-classification.test.ts` scans the framework sources for every
 * `corabase.<name>` table they create and fails on one this does not classify.
 */
const CORA_SCHEMA_ONLY_TABLES: readonly string[] = [
  // the BaaS catalog (`packages/server/src/baas/catalog-ddl.ts`)
  "table_meta",
  "storage_policies",
  "webhooks",
  "cron_jobs",
  "roles",
  // the legacy roles junction, migrated into `users.roles` and dropped at boot
  "user_roles",
  // auth and MCP stores (the MCP ones are also withheld from the request
  // roles in `corabase`: `CORA_SCHEMA_WITHHELD_TABLES`)
  "auth_device_logins",
  "oauth_clients",
  "oauth_authorization_codes",
  "oauth_refresh_tokens",
  "oauth_consents",
  "mcp_confirmations",
  // platform services
  "push_subscriptions",
  "saved_apps",
  "sql_snippets",
  "sql_files",
  // the review plugin's queue
  "staged_changes"
];

/**
 * Corabase's own tables, by unqualified name.
 *
 * Reused from `util/internal-tables`, which maintains it for the privilege
 * revoke, plus {@link CORA_SCHEMA_ONLY_TABLES}, the `corabase` tables that list
 * must not claim in every schema. It already excludes `users` for the reason that matters to this
 * function too: the auth user table is also a collection, with RLS and
 * policies, and hiding it would hide the one table almost every policy
 * references.
 *
 * That list is deliberately willing to claim common nouns — `jobs`, `branches`,
 * `api_keys` — because its own caller re-checks each against `relrowsecurity`.
 * This function has no such signal, so the layer above supplies it: a table the
 * project MAPS to a collection is classified as the customer's before this is
 * consulted at all.
 */
const INTERNAL_TABLE_NAMES: ReadonlySet<string> = new Set([
  ...CORABASE_INTERNAL_TABLES,
  ...CORA_SCHEMA_ONLY_TABLES
]);

export function classifyTable(
  tableName: string,
  schemaName: string,
): TableCategory {
  if (CORABASE_INTERNAL_PREFIXES.some((prefix) => tableName.startsWith(prefix))) {
    return "corabase-internal";
  }

  // Shared ground: Corabase's plumbing and the customer's collections both live
  // here, so the NAME decides, not the schema.
  if (schemaName === frameworkTableSchema()) {
    return INTERNAL_TABLE_NAMES.has(tableName) ? "corabase-internal" : "user";
  }

  if (CORABASE_INTERNAL_SCHEMAS.includes(schemaName)) {
    return "corabase-internal";
  }

  return "user";
}

/**
 * Convenience predicate that checks whether a table is Corabase-internal.
 *
 * @param tableName  - The unqualified name of the table.
 * @param schemaName - The schema the table belongs to.
 * @returns `true` if the table is classified as `"corabase-internal"`.
 */
export function isCorabaseInternalTable(
  tableName: string,
  schemaName: string,
): boolean {
  return classifyTable(tableName, schemaName) === "corabase-internal";
}

/** SQL query that detects junction tables in the `public` schema. */
export const JUNCTION_TABLES_SQL = `
  SELECT t.table_name
  FROM information_schema.tables t
  WHERE t.table_schema = 'public'
    AND t.table_type = 'BASE TABLE'
    AND NOT EXISTS (
      SELECT 1
      FROM information_schema.columns c
      WHERE c.table_schema = t.table_schema
        AND c.table_name = t.table_name
        AND c.column_name NOT IN (
          SELECT kcu.column_name
          FROM information_schema.key_column_usage kcu
          JOIN information_schema.table_constraints tc
            ON tc.constraint_name = kcu.constraint_name
            AND tc.table_schema = kcu.table_schema
          WHERE tc.constraint_type = 'FOREIGN KEY'
            AND kcu.table_schema = t.table_schema
            AND kcu.table_name = t.table_name
        )
    )
`;

/**
 * Asynchronously detect junction (link) tables in the `public` schema.
 *
 * A junction table is defined as a table where **every** column participates in
 * at least one foreign-key constraint.
 *
 * @param executeSql - A callback that executes a raw SQL string and returns the
 *                     resulting rows.
 * @returns A `Set` containing the names of all detected junction tables.
 */
export async function detectJunctionTables(
  executeSql: (sql: string) => Promise<Record<string, unknown>[]>,
): Promise<Set<string>> {
  const rows = await executeSql(JUNCTION_TABLES_SQL);
  const junctionTables = new Set<string>();

  for (const row of rows) {
    if (typeof row.table_name === "string") {
      junctionTables.add(row.table_name);
    }
  }

  return junctionTables;
}

// The pre-Corabase names, kept so code written against them still compiles.
/** @deprecated Renamed to `isCorabaseInternalTable` in 0.39. */
export { isCorabaseInternalTable as isRebaseInternalTable };

// The pre-Corabase names of these constants (their values did not change).
/** @deprecated Renamed to `CORABASE_INTERNAL_SCHEMAS` in 0.39. */
export { CORABASE_INTERNAL_SCHEMAS as REBASE_INTERNAL_SCHEMAS };
/** @deprecated Renamed to `CORABASE_INTERNAL_PREFIXES` in 0.39. */
export { CORABASE_INTERNAL_PREFIXES as REBASE_INTERNAL_PREFIXES };
