/**
 * Compare the committed `schema.generated.ts` against the live catalogue, and
 * say so — once per difference, at boot, as a warning and nothing more.
 *
 * The runtime stopped reading that file for its tables (see
 * `catalogue-schema.ts`), which removes an entire class of production failure
 * and creates a smaller one: a stale file is now *invisible*. It is still real —
 * it is what Atlas plans migrations from, what `db push` diffs, what `eject`
 * writes out and what user code imports — so a project whose file no longer
 * describes its database will hit it later, in a tool, with no clue that boot
 * already knew.
 *
 * Hence this: a guard rather than a doc. It never fails boot and never changes
 * what is served — the previous arrangement, where the file could do both,
 * is exactly what was removed.
 *
 * `generated-schema-staleness.ts` answers a narrower question (does the file
 * name every declared table) from the file's *source text*. This one
 * compares the loaded module against the database, column by column.
 */
import { getTableColumns, getTableName as drizzleTableName, isTable } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import type { TableDescriptor } from "@corabase/types";
import { logger } from "@corabase/server";

import { AUTH_USERS_COLUMNS } from "./auth-users-columns";
import type { TableMeta } from "./introspect-db-logic";
import { bareTableName } from "./config-relations";
import { readCatalogueSchema } from "./catalogue-schema";
import type { Queryable } from "./introspect-runtime";
import { servedKeyOf } from "./relation-names";

export type SchemaDifferenceKind =
    | "missing-table"
    | "missing-column"
    | "extra-column"
    | "type"
    | "nullability";

export interface SchemaDifference {
    kind: SchemaDifferenceKind;
    /** Bare table name, as both sides spell it. */
    table: string;
    /** The slug of the declared table backed by that table, when one is. */
    slug?: string;
    /** The column, in database terms. */
    column?: string;
    /** The key it is served under, where the table declares it. */
    key?: string;
    /** What `schema.generated.ts` says. */
    generated?: string;
    /** What the database says. */
    live?: string;
}

/**
 * The families a boot warning is worth raising over.
 *
 * Deliberately coarse. `varchar(120)` and `text` are the same family because the
 * runtime treats them identically and a warning about the difference would fire
 * on every boot of a correct project — the widths still reach Postgres, which
 * enforces them. What this is looking for is the kind of drift that changes what
 * a value *is*: a number that became text, a timestamp that became a date, a
 * column that stopped existing.
 */
export function typeFamily(sqlType: string | undefined): string {
    if (!sqlType) return "unknown";
    let type = sqlType.trim().toLowerCase();
    const isArray = type.endsWith("[]") || type.startsWith("_");
    type = type.replace(/\[\]$/, "").replace(/^_/, "");
    // Strip the modifier: varchar(255), numeric(10,2), vector(1536), char(2).
    type = type.replace(/\s*\([^)]*\)\s*$/, "").trim();

    const family = FAMILIES[type] ?? type;
    return isArray ? `${family}[]` : family;
}

const FAMILIES: Record<string, string> = {
    // strings
    text: "text",
    varchar: "text",
    "character varying": "text",
    bpchar: "text",
    char: "text",
    character: "text",
    citext: "text",
    name: "text",
    // integers
    int2: "integer",
    smallint: "integer",
    smallserial: "integer",
    int4: "integer",
    int: "integer",
    integer: "integer",
    serial: "integer",
    int8: "bigint",
    bigint: "bigint",
    bigserial: "bigint",
    // approximate and exact numerics: kept apart, because one rounds
    float4: "float",
    real: "float",
    float8: "float",
    "double precision": "float",
    numeric: "numeric",
    decimal: "numeric",
    money: "numeric",
    // the rest
    bool: "boolean",
    boolean: "boolean",
    uuid: "uuid",
    json: "json",
    jsonb: "jsonb",
    date: "date",
    time: "time",
    "time without time zone": "time",
    timetz: "time",
    "time with time zone": "time",
    timestamp: "timestamp",
    "timestamp without time zone": "timestamp",
    timestamptz: "timestamptz",
    "timestamp with time zone": "timestamptz",
    interval: "interval",
    bytea: "bytea",
    tsvector: "tsvector",
    tsquery: "tsquery",
    vector: "vector"
};

/** One catalogue column, reduced to the three facts this compares. */
interface CatalogueColumn {
    name: string;
    family: string;
    notNull: boolean;
}

function catalogueColumns(meta: TableMeta): Map<string, CatalogueColumn> {
    const columns = new Map<string, CatalogueColumn>();
    for (const col of meta.columns) {
        columns.set(col.column_name, {
            name: col.column_name,
            // `udt_name` over `data_type`: the latter reports "ARRAY" and
            // "USER-DEFINED" where the former is the concrete type, and an enum
            // has to compare by its own type name against the module's pgEnum.
            family: typeFamily(col.udt_name || col.data_type),
            notNull: col.is_nullable === "NO"
        });
    }
    return columns;
}

/**
 * Every way the generated module and the database disagree, for the tables both
 * describe.
 *
 * One-directional in one respect only: a table the module has and the database
 * does not is reported (that is the stale-file case), while a table the database
 * has and the module does not is left alone — a database may hold anything, and
 * the declared-tables-vs-file question is `generated-schema-staleness`'s.
 */
export function diffGeneratedSchemaAgainstCatalogue(options: {
    /** The `tables` export of the bundle's schema module. */
    generated: Record<string, unknown> | undefined;
    /** What was introspected for this data source, keyed by bare table name. */
    catalogue: Map<string, TableMeta>;
    /** The declared tables of this source, so a column can be named by its key. */
    tables: readonly TableDescriptor[];
}): SchemaDifference[] {
    const { generated, catalogue, tables } = options;
    if (!generated) return [];

    const declaredByTable = new Map<string, TableDescriptor>();
    for (const descriptor of tables) declaredByTable.set(bareTableName(descriptor.table), descriptor);

    const differences: SchemaDifference[] = [];

    for (const value of Object.values(generated)) {
        if (!isTable(value)) continue;
        const table = drizzleTableName(value as PgTable);
        const declared = declaredByTable.get(table);
        const at = { table, slug: declared?.slug };

        const meta = catalogue.get(table);
        if (!meta) {
            // Only for a table this source declares: the module
            // carries every table of the project, including the ones another
            // data source holds, and those are legitimately absent here.
            if (declared) differences.push({ ...at, kind: "missing-table" });
            continue;
        }

        const live = catalogueColumns(meta);
        const seen = new Set<string>();

        // On the auth table, auth owns its own columns' contract and the
        // generated file deliberately does not carry it: `render-drizzle` drops
        // the columns an auth table does not declare (`is_anonymous`,
        // `tokens_valid_after`) because drizzle-kit creates no auth table, and
        // the table's own column definitions say nothing about the
        // `NOT NULL DEFAULT` that `ensureAuthTablesExist` applies.
        //
        // Comparing them anyway reported seven differences on a project nobody
        // had touched yet, and prescribed `corabase schema generate` — which
        // regenerates the file from the same table and cannot change any
        // of them. A warning that survives its own remedy teaches the reader to
        // ignore the next one, so these are not differences. A *type* mismatch
        // still is: that is the file and the database disagreeing about
        // something neither side intends.
        const authOwned = declared?.auth
            ? new Set(AUTH_USERS_COLUMNS.map(c => c.column))
            : undefined;

        for (const [key, column] of Object.entries(getTableColumns(value as PgTable))) {
            const name = (column as { name?: string }).name ?? key;
            seen.add(name);
            const columnKey = declared ? servedKeyOf(declared, name) : key;
            const generatedFamily = typeFamily((column as { getSQLType?: () => string }).getSQLType?.());
            const generatedNotNull = Boolean((column as { notNull?: boolean }).notNull);

            const found = live.get(name);
            if (!found) {
                differences.push({ ...at, kind: "missing-column", column: name, key: columnKey, generated: generatedFamily });
                continue;
            }
            if (found.family !== generatedFamily) {
                differences.push({
                    ...at,
                    kind: "type",
                    column: name,
                    key: columnKey,
                    generated: generatedFamily,
                    live: found.family
                });
            }
            if (found.notNull !== generatedNotNull && !authOwned?.has(name)) {
                differences.push({
                    ...at,
                    kind: "nullability",
                    column: name,
                    key: columnKey,
                    generated: generatedNotNull ? "NOT NULL" : "nullable",
                    live: found.notNull ? "NOT NULL" : "nullable"
                });
            }
        }

        for (const [name, column] of live) {
            if (seen.has(name)) continue;
            if (authOwned?.has(name)) continue;
            differences.push({
                ...at,
                kind: "extra-column",
                column: name,
                key: declared ? servedKeyOf(declared, name) : name,
                live: column.family
            });
        }
    }

    return differences;
}

/**
 * Boot's drift question, asked of a database from outside a boot.
 *
 * The same two calls boot makes before it warns, with the arguments it makes
 * them with: the catalogue read the way the registry reads it
 * ({@link readCatalogueSchema}), then {@link diffGeneratedSchemaAgainstCatalogue}
 * over its metadata. `corabase doctor` asks through here, because the boot
 * warning sends the reader to the doctor for "the full report" — and while the
 * doctor compared on its own terms, it answered "In sync" over a NOT NULL and a
 * left-behind column that boot had just warned about.
 *
 * `tables` are the data source's own, as boot filters them.
 */
export async function readGeneratedSchemaDrift(options: {
    client: Queryable;
    /** The `tables` export of `schema.generated.ts`. */
    generated: Record<string, unknown> | undefined;
    tables: readonly TableDescriptor[];
    defaultSchema: string;
}): Promise<SchemaDifference[]> {
    const { client, generated, tables, defaultSchema } = options;
    if (!generated || tables.length === 0) return [];
    const catalogue = await readCatalogueSchema({ client, tables, defaultSchema });
    return diffGeneratedSchemaAgainstCatalogue({ generated, catalogue: catalogue.meta, tables });
}

/** One line, in the terms the reader has: table slug, column key, column. */
export function describeSchemaDifference(difference: SchemaDifference): string {
    const where = difference.slug
        ? `${difference.slug} (table "${difference.table}")`
        : `table "${difference.table}"`;
    const field = difference.column
        ? `${difference.key && difference.key !== difference.column
            ? `${difference.key} → "${difference.column}"`
            : `"${difference.column}"`}`
        : undefined;

    switch (difference.kind) {
        case "missing-table":
            return `${where} is in schema.generated.ts but not in the database`;
        case "missing-column":
            return `${where}: ${field} is in schema.generated.ts but not in the database`;
        case "extra-column":
            return `${where}: ${field} is in the database but not in schema.generated.ts (${difference.live})`;
        case "type":
            return `${where}: ${field} is ${difference.generated} in schema.generated.ts and ${difference.live} in the database`;
        case "nullability":
            return `${where}: ${field} is ${difference.generated} in schema.generated.ts and ${difference.live} in the database`;
    }
}

/**
 * The `corabase schema reconcile` line for a difference it can apply: a column
 * the database requires and the table made nullable, or one the table no
 * longer declares. Undefined for the rest.
 */
export function reconcileFix(difference: SchemaDifference): string | undefined {
    if (difference.kind === "nullability" && difference.live === "NOT NULL") return "corabase schema reconcile";
    if (difference.kind === "extra-column" && difference.slug) {
        return `corabase schema reconcile --drop ${difference.slug}.${difference.column}`;
    }
    return undefined;
}

/**
 * Report the differences, one warning each, and never throw.
 *
 * Per difference rather than one summary block on purpose: these are read out of
 * a log aggregator as often as a terminal, and a single multi-line message
 * cannot be filtered down to the one table somebody is looking at.
 *
 * The fix it names is `corabase db push`. `corabase dev` rewrites
 * schema.generated.ts from the tables on every change, and boot applies
 * only additive changes, so what is still different at boot is the database
 * behind the file: a rename, a dropped column, a narrowed type, a NOT NULL.
 * `corabase schema generate` rewrites the file and leaves the database as it is,
 * so it is named only for tables that changed since the file was written.
 */
export function warnOnGeneratedSchemaDrift(differences: SchemaDifference[]): void {
    if (differences.length === 0) return;

    logger.warn(
        `schema.generated.ts and the database disagree (${differences.length} difference` +
        `${differences.length === 1 ? "" : "s"}). Boot applies only additive changes; these are the ones it ` +
        "left for you. Run `corabase db push` to apply them (it shows the plan and asks before anything " +
        "destructive), or `corabase db generate` for a migration. A NOT NULL to relax or a column to drop " +
        "can also be applied through the running backend, Corabase Cloud included: `corabase schema reconcile`. " +
        "If backend/schema changed since schema.generated.ts was written, run `corabase schema generate` first.",
        { component: "schema", differences: differences.length, fix: "corabase db push" }
    );

    for (const difference of differences) {
        logger.warn(describeSchemaDifference(difference), {
            component: "schema",
            schemaDrift: {
                kind: difference.kind,
                table: difference.table,
                slug: difference.slug,
                column: difference.column,
                key: difference.key,
                generated: difference.generated,
                live: difference.live
            },
            fix: reconcileFix(difference) ?? "corabase db push"
        });
    }
}
