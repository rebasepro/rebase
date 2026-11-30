import type { PgTable, AnyPgColumn } from "drizzle-orm/pg-core";

/** Drizzle PgTable with column access by name. Runtime Drizzle tables satisfy this shape. */
export type CorabasePgTable = PgTable & Record<string, AnyPgColumn>;

/**
 * Read a statically-declared drizzle table as one whose columns are looked up
 * by name.
 *
 * The auth services take either the tables this package declares or a host
 * application's own, and reach their columns through strings — `has("aal")`,
 * `col("sessionId")` — because which columns exist is a property of the
 * database in front of them, not of the schema this package compiled against.
 * That is what {@link CorabasePgTable} is for.
 *
 * A concrete table does not satisfy it: its columns have specific types and it
 * carries methods and symbols besides, so `Record<string, AnyPgColumn>` is not
 * a supertype and a direct `as` is refused. Written out, that refusal was
 * answered six times with a double cast to `CorabasePgTable`, which also discarded
 * the check that the thing being converted is a table at all — the parameter
 * below is what restores it.
 */
export function asCorabasePgTable(table: PgTable): CorabasePgTable {
    return table as CorabasePgTable;
}

// The pre-Corabase names, kept so code written against them still compiles.
/** @deprecated Renamed to `CorabasePgTable` in 0.39. */
export type { CorabasePgTable as RebasePgTable };
/** @deprecated Renamed to `asCorabasePgTable` in 0.39. */
export { asCorabasePgTable as asRebasePgTable };
