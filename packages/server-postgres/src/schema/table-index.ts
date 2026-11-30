/**
 * The one place a table's `indexes` become `CREATE INDEX`.
 *
 * Like `search-column.ts` and `vector-index.ts`, this module exists so the DDL
 * generator and the boot-time ensure render the *same* specification rather
 * than describing the same index twice, differently.
 *
 * ## Why every form here is core Postgres
 *
 * `cora db push` runs `atlas schema apply`, which materialises the desired
 * state in a bare scratch database to plan against. `--exclude` does not
 * suppress that replay, and `CREATE EXTENSION` cannot go in the file. So an
 * index wanting `gin_trgm_ops` or `vector_cosine_ops` would parse, plan, and
 * then fail against a database the author has never heard of. Those are
 * refused here instead, and redirected to the feature that owns them: trigram
 * search is `search:`, ANN is a `vector` property.
 *
 * Verified against atlas v1.2.3 and Postgres 18 before this was written: plain,
 * composite with `DESC NULLS LAST`, partial, unique, covering `INCLUDE`, `GIN`
 * and expression indexes all parse, apply, and re-plan clean. The Atlas
 * limitation that forced the search carve-out is that it will not parse a file
 * containing a function *definition* — a function *call* inside an index is
 * fine. That is why this module needs no carve-out and search did.
 *
 * ## Why the name carries a hash
 *
 * `CREATE INDEX IF NOT EXISTS` is a **name** check, not a definition check. A
 * readable name means a changed declaration keeps the old index and reports
 * success, forever. Hashing the index's *semantics* into its name makes a
 * redefinition a different object: the new one is built before the old one is
 * dropped, there is never a window with no index, and drift detection reduces
 * to a set difference over names.
 */
import type {
    TableDescriptor,
    TableIndex,
    TableIndexKey,
    TableIndexPredicate
} from "@corabase/types";
import { columnByKey, columnNameOf } from "@corabase/common";
import { sha1Hex, truncateToBytes } from "@corabase/utils";

export type IndexMethod = "btree" | "gin" | "brin";

/** A key column, with the ordering Postgres will actually apply. */
export interface ResolvedIndexKey {
    column: string;
    /** Always concrete. `btree` defaults ascending; unordered methods report `asc`. */
    direction: "asc" | "desc";
    /** Postgres's own default: `last` under `asc`, `first` under `desc`. */
    nulls: "first" | "last";
}

/** A predicate resolved onto column names, ready to render and to hash. */
export type ResolvedPredicate =
    | { column: string; op: "=" | "!=" | "<" | "<=" | ">" | ">="; value: string | number | boolean }
    | { column: string; op: "is null" | "is not null" }
    | { column: string; op: "in"; value: readonly (string | number)[] }
    | { and: readonly ResolvedPredicate[] };

/** One index, fully resolved. The only shape the renderers accept. */
export interface TableIndexSpec {
    schema: string;
    table: string;
    method: IndexMethod;
    unique: boolean;
    keys: ResolvedIndexKey[];
    include: string[];
    predicate: ResolvedPredicate | null;
    /**
     * The author's one-line justification, when there is one. Never enters
     * the name. A legacy `indexes` entry must state it; a table's may not.
     */
    reason?: string;
    /** Derived by {@link deriveIndexName}. Frozen — see the module comment. */
    indexName: string;
    /**
     * Set when Corabase derived this index for a foreign key rather than anybody
     * declaring it — see {@link foreignKeyIndexSpec}. Never enters the name, so
     * the derived index and a declared one over the same column are one object.
     *
     * Read by exactly one consumer: boot-ensure, which builds these in the
     * background on a table that already exists instead of holding the boot
     * for the build. Every renderer treats them like any other index.
     */
    derived?: "foreign-key";
}

/**
 * A declaration that cannot become an index.
 *
 * Thrown at build time, naming the collection and the array position, because
 * the alternative is a `CREATE INDEX` that fails during a push with a Postgres
 * error mentioning a column the author never wrote.
 */
export class TableIndexConfigError extends Error {
    readonly collectionSlug: string;
    readonly position: number;

    constructor(collectionSlug: string, position: number, message: string) {
        super(`${collectionSlug}.indexes[${position}]: ${message}`);
        this.name = "TableIndexConfigError";
        this.collectionSlug = collectionSlug;
        this.position = position;
    }
}

/** Postgres allows 32 key columns. See the doc comment on `on`. */
export const MAX_INDEX_KEYS = 5;

/**
 * `_ix`/`_ux` plus `_` plus 7 hex — the part of the name that must always
 * survive truncation, and therefore is never inside the truncated portion.
 */
const NAME_SUFFIX_BYTES = 11;

/**
 * Every Corabase-managed index name, and nothing else.
 *
 * The terminal `_ix_`/`_ux_` plus exactly seven lowercase hex characters is
 * what separates this scheme from every other producer in the codebase —
 * `_fkey`, `_gin`, `_trgm`, `_pkey`, `_key`, the vector distances, and the
 * `idx_` prefix auth uses. `_idx` was rejected as a tail because it is already
 * taken for real: `users_email_verification_token_idx` is byte-for-byte what a
 * naive `<table>_<column>_idx` derives on an auth-enabled `users` collection.
 *
 * Load-bearing for safety, not just tidiness. An index that does NOT match this
 * belongs to somebody else — a hand-written one, or one an introspected
 * database arrived with — and is excluded from the Atlas diff so the push
 * cannot drop it.
 */
export const isCorabaseIndexName = (name: string): boolean => /_(?:ix|ux)_[0-9a-f]{7}$/.test(name);

const isOrderedMethod = (method: IndexMethod): boolean => method === "btree";

/**
 * The parts of an index that decide what it *is*.
 *
 * A semantic projection, not the rendered statement — the same arrangement as
 * `getPolicyNameHash`, and for the same reason. A change to how this file
 * formats SQL (eliding a default `USING btree`, quoting differently, emitting
 * `NULLS LAST` explicitly) must not silently rename every index in every
 * deployed database. Hashing generator output would make every cosmetic edit a
 * fleet-wide DROP + CREATE.
 *
 * `reason` is deliberately absent: rewording a comment must not rebuild an
 * index. `nulls` is the *effective* placement, so writing Postgres's own
 * default down is a no-op rather than a redefinition.
 *
 * `v` is the only escape hatch, and it is expensive on purpose: bumping it
 * renames every index in the field.
 */
export const indexFingerprint = (spec: Omit<TableIndexSpec, "indexName">): string => sha1Hex(JSON.stringify({
    v: 1,
    s: spec.schema,
    t: spec.table,
    m: spec.method,
    u: spec.unique,
    k: spec.keys.map(k => [k.column, k.direction, k.nulls]),
    i: spec.include,
    w: spec.predicate
})).substring(0, 7);

/**
 * `<table>_<columns>_ix_<hash>`, or `_ux_` when unique.
 *
 * Truncation eats the readable head and never the hash. `toPostgresIdentifier`
 * truncates the whole string at 63 bytes, which on a hashed name would cut off
 * the one part that makes it unique — the failure already frozen into
 * `contracts/derived-names.txt`, where a foreign key is recorded with its
 * `_fkey` suffix truncated away, so a second foreign key on that table would
 * derive a byte-identical name.
 */
export const deriveIndexName = (spec: Omit<TableIndexSpec, "indexName">): string => {
    // Built suffix-first, so the two parts that carry meaning — the `_ix`/`_ux`
    // tag that {@link isCorabaseIndexName} matches on, and the fingerprint — are
    // never in the string being truncated. Composing the whole name and then
    // trimming it to 63 loses both, silently: an 80-byte table name yields
    // `xxxx…xxx_610bb9e` with the tag gone, so the index stops being
    // recognisable as Corabase's and `db push` treats it as foreign forever.
    const tag = spec.unique ? "ux" : "ix";
    const suffix = `_${tag}_${indexFingerprint(spec)}`;
    const readable = `${spec.table}_${spec.keys.map(k => k.column).join("_")}`;
    return `${truncateToBytes(readable, 63 - NAME_SUFFIX_BYTES)}${suffix}`;
};

const quoteLiteral = (value: string | number | boolean): string => {
    if (typeof value === "number") return String(value);
    if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
    return `'${value.replace(/'/g, "''")}'`;
};

/** Render a resolved predicate as the body of a `WHERE` clause. */
export const renderPredicate = (predicate: ResolvedPredicate): string => {
    if ("and" in predicate) {
        // Always parenthesised. Postgres would apply the same precedence
        // without it, but the rendered SQL is read by people diffing a plan.
        return predicate.and.map(renderPredicate).join(" AND ");
    }
    switch (predicate.op) {
        case "is null":
        case "is not null":
            return `"${predicate.column}" ${predicate.op.toUpperCase()}`;
        case "in":
            return `"${predicate.column}" IN (${predicate.value.map(quoteLiteral).join(", ")})`;
        default:
            return `"${predicate.column}" ${predicate.op} ${quoteLiteral(predicate.value)}`;
    }
};

/**
 * The `CREATE INDEX` for one spec.
 *
 * `concurrently` is a parameter rather than a string replacement on the way
 * out. `search-column.ts` and `vector-index.ts` both reach for
 * `.replace("CREATE INDEX IF NOT EXISTS", …)` instead, which silently does
 * nothing for a UNIQUE index — the rendered text is `CREATE UNIQUE INDEX …`
 * and the pattern never matches.
 */
export const tableIndexStatement = (
    spec: TableIndexSpec,
    options: { concurrently?: boolean; ifNotExists?: boolean } = {}
): string => {
    const unique = spec.unique ? "UNIQUE " : "";
    const concurrently = options.concurrently ? "CONCURRENTLY " : "";
    const ifNotExists = options.ifNotExists ? "IF NOT EXISTS " : "";
    const using = spec.method === "btree" ? "" : ` USING ${spec.method}`;

    const keys = spec.keys.map(k => {
        if (!isOrderedMethod(spec.method)) return `"${k.column}"`;
        const direction = k.direction === "desc" ? " DESC" : "";
        // Emitted only when it is not what the direction already implies, so
        // the rendered SQL matches what `pg_get_indexdef` reads back and a
        // re-plan finds no difference.
        const impliedNulls = k.direction === "desc" ? "first" : "last";
        const nulls = k.nulls === impliedNulls ? "" : ` NULLS ${k.nulls.toUpperCase()}`;
        return `"${k.column}"${direction}${nulls}`;
    }).join(", ");

    const include = spec.include.length > 0
        ? ` INCLUDE (${spec.include.map(c => `"${c}"`).join(", ")})`
        : "";
    const where = spec.predicate ? ` WHERE ${renderPredicate(spec.predicate)}` : "";

    return `CREATE ${unique}INDEX ${concurrently}${ifNotExists}"${spec.indexName}" ` +
        `ON "${spec.schema}"."${spec.table}"${using} (${keys})${include}${where};`;
};

export const tableIndexStatements = (
    specs: readonly TableIndexSpec[],
    options: { concurrently?: boolean; ifNotExists?: boolean } = {}
): string[] => specs.map(spec => tableIndexStatement(spec, options));

/** One index key, as the spec builder reads it. */
interface IndexKeySource {
    key: string;
    direction?: "asc" | "desc";
    nulls?: "first" | "last";
}

/** A predicate, as the spec builder reads it. */
type IndexPredicateSource =
    | { key: string; op: "=" | "!=" | "<" | "<=" | ">" | ">="; value: string | number | boolean }
    | { key: string; op: "is null" | "is not null" }
    | { key: string; op: "in"; value: readonly (string | number)[] }
    | { and: readonly IndexPredicateSource[] };

/** One declared index, as the spec builder reads it. */
interface IndexSource {
    on: readonly IndexKeySource[];
    using?: IndexMethod;
    unique?: boolean;
    include?: readonly string[];
    where?: IndexPredicateSource;
    /** Absent or blank: no reason (an index may leave it out). */
    reason?: string;
}

/** The table the indexes are declared on. */
interface IndexTableSource {
    slug: string;
    schema: string;
    table: string;
    /** The primary-key columns. */
    primaryKey: readonly string[];
    indexes: readonly IndexSource[];
    /** The SQL column a key names; calls `fail` for a key that names none. */
    column(key: string, fail: (message: string) => never): string;
    /** Whether the key's own column already carries a single-column UNIQUE. */
    declaresUnique(key: string): boolean;
}

const tableIndexKey = (entry: string | TableIndexKey): IndexKeySource => typeof entry === "string"
    ? { key: entry }
    : {
        key: entry.column,
        ...(entry.direction !== undefined ? { direction: entry.direction } : {}),
        ...(entry.nulls !== undefined ? { nulls: entry.nulls } : {})
    };

const tablePredicate = (predicate: TableIndexPredicate): IndexPredicateSource => {
    if ("and" in predicate) return { and: predicate.and.map(tablePredicate) };
    switch (predicate.op) {
        case "is null":
        case "is not null": return { key: predicate.column, op: predicate.op };
        case "in": return { key: predicate.column, op: "in", value: predicate.value };
        default: return { key: predicate.column, op: predicate.op, value: predicate.value };
    }
};

const tableIndexSource = (index: TableIndex): IndexSource => ({
    on: index.columns.map(tableIndexKey),
    ...(index.using !== undefined ? { using: index.using } : {}),
    ...(index.unique !== undefined ? { unique: index.unique } : {}),
    ...(index.include !== undefined ? { include: index.include } : {}),
    ...(index.where !== undefined ? { where: tablePredicate(index.where) } : {}),
    ...(index.reason !== undefined ? { reason: index.reason } : {})
});

/**
 * The SQL column an index key names on a table: a column key, or a
 * `belongsTo` relation (its foreign-key column). Another relation kind has no
 * column here — its foreign key is on the target, or in a junction.
 */
const tableIndexColumn = (table: TableDescriptor, key: string, fail: (message: string) => never): string => {
    const column = columnByKey(table, key);
    if (column) return column.column;
    const relation = table.relations.find(candidate => candidate.name === key);
    if (relation?.kind === "belongsTo") return relation.localKey;
    if (relation) {
        return fail(
            `"${key}" is a ${relation.kind} relation, which has no column on this table — ` +
            `the foreign key lives on "${relation.target}". Declare the index there.`
        );
    }
    return fail(`"${key}" is no column key or \`belongsTo\` relation of this table.`);
};

/**
 * Every index one table declares (`indexes`), resolved and named, read from
 * its descriptor — what the planner calls, for a table and for a
 * materialized view's stored rows alike.
 *
 * Throws {@link TableIndexConfigError} rather than dropping a bad entry.
 */
export const buildTableIndexSpecs = (table: TableDescriptor): TableIndexSpec[] => {
    const declared = table.indexes;
    if (!declared || declared.length === 0) return [];
    return indexSpecsFrom({
        slug: table.slug,
        schema: table.schema,
        table: table.table,
        primaryKey: table.primaryKey.map(key => columnNameOf(table, key) ?? key),
        indexes: declared.map(tableIndexSource),
        column: (key, fail) => tableIndexColumn(table, key, fail),
        declaresUnique: key => {
            const column = columnByKey(table, key);
            if (column) return column.unique === true;
            const relation = table.relations.find(candidate => candidate.name === key);
            if (relation?.kind !== "belongsTo") return false;
            return table.columns.some(candidate => candidate.column === relation.localKey && candidate.unique === true);
        }
    });
};

const resolveSourcePredicate = (
    source: IndexTableSource,
    predicate: IndexPredicateSource,
    fail: (message: string) => never
): ResolvedPredicate => {
    if ("and" in predicate) {
        return { and: predicate.and.map(p => resolveSourcePredicate(source, p, fail)) };
    }
    const column = source.column(predicate.key, fail);
    switch (predicate.op) {
        case "is null":
        case "is not null":
            return { column, op: predicate.op };
        case "in": {
            const seen = new Set(predicate.value);
            if (seen.size !== predicate.value.length) {
                fail(`the \`in\` list for "${predicate.key}" repeats a value, which changes nothing.`);
            }
            return { column, op: "in", value: [...predicate.value] };
        }
        default:
            return { column, op: predicate.op, value: predicate.value };
    }
};

const indexSpecsFrom = (source: IndexTableSource): TableIndexSpec[] => {
    const { slug, schema, table } = source;
    const pk = [...source.primaryKey].sort().join(",");

    const specs: TableIndexSpec[] = [];
    const byName = new Map<string, number>();

    source.indexes.forEach((index, position) => {
        const fail = (message: string): never => {
            throw new TableIndexConfigError(slug, position, message);
        };

        if (index.on.length === 0) {
            fail("`on` must name at least one column.");
        }
        if (index.on.length > MAX_INDEX_KEYS) {
            fail(`\`on\` has ${index.on.length} keys; the limit is ${MAX_INDEX_KEYS}. Payload columns belong in \`include\`.`);
        }

        const method: IndexMethod = index.using ?? "btree";
        const unique = method === "btree" && Boolean(index.unique);
        if (!isOrderedMethod(method)) {
            for (const key of index.on) {
                if (key.direction !== undefined || key.nulls !== undefined) {
                    fail(`access method "${method}" does not support ASC/DESC or NULLS options.`);
                }
            }
        }

        const keys: ResolvedIndexKey[] = index.on.map(key => {
            const column = source.column(key.key, fail);
            const direction = key.direction ?? "asc";
            const nulls = key.nulls ?? (direction === "desc" ? "first" : "last");
            return { column, direction, nulls };
        });

        const duplicateKey = keys.map(k => k.column).find((c, i, all) => all.indexOf(c) !== i);
        if (duplicateKey) fail(`"${duplicateKey}" appears twice in \`on\`.`);

        if (keys.map(k => k.column).sort().join(",") === pk && pk !== "") {
            fail(`this is the primary key — "${table}_pkey" already indexes exactly these columns.`);
        }

        const include = (index.include ?? []).map(key => source.column(key, fail));
        const overlap = include.find(c => keys.some(k => k.column === c));
        if (overlap) fail(`"${overlap}" is in both \`on\` and \`include\`; Postgres rejects the overlap.`);

        if (unique && keys.length === 1) {
            const key = index.on[0].key;
            if (source.declaresUnique(key)) {
                fail(
                    `"${key}" already declares a single-column UNIQUE (\`.unique()\`, legacy \`validation.unique\`). ` +
                    "Two declarations of one guarantee — remove one."
                );
            }
        }

        const predicate = index.where ? resolveSourcePredicate(source, index.where, fail) : null;

        const reason = index.reason === undefined || index.reason.trim() === "" ? {} : { reason: index.reason };
        const withoutName = { schema, table, method, unique, keys, include, predicate, ...reason };
        const indexName = deriveIndexName(withoutName);

        const clash = byName.get(indexName);
        if (clash !== undefined) {
            fail(`derives the same name as indexes[${clash}] — they are the same index declared twice.`);
        }
        byName.set(indexName, position);

        specs.push({ ...withoutName, indexName });
    });

    return specs;
};

/**
 * The stable order every consumer of a set of index specs uses.
 *
 * Exported because the boot-time diff reads the specs off the schema plan
 * rather than rebuilding them, and it has to reach the same order the CLI's
 * exclude list and `schema.sql` do — a second sort written out beside this one
 * is a second order the moment either is edited.
 */
export const sortIndexSpecs = (specs: readonly TableIndexSpec[]): TableIndexSpec[] =>
    [...specs].sort((a, b) =>
        a.schema.localeCompare(b.schema) ||
        a.table.localeCompare(b.table) ||
        a.indexName.localeCompare(b.indexName));

// ── Foreign-key indexes ──────────────────────────────────────────────────────

/**
 * The `reason` a derived foreign-key index carries. Never part of the name —
 * see {@link indexFingerprint} — so rewording it renames nothing.
 */
export const FOREIGN_KEY_INDEX_REASON =
    "Derived for a foreign key: Postgres indexes the key a constraint points at, never the column holding it.";

/**
 * Whether an index already serves an equality lookup on `column` alone.
 *
 * A btree whose *leading* key is the column does, unique or not — that is the
 * prefix rule, and it is why a composite `(author_id, created_at)` makes a
 * second index on `author_id` pure write amplification. A partial index does
 * not: it serves only the rows its predicate admits, and a foreign-key lookup
 * has to reach every row. Nor does GIN or BRIN, which answer different
 * questions than "the rows whose key is one of these".
 */
export const leadsWithColumn = (spec: Pick<TableIndexSpec, "method" | "predicate" | "keys">, column: string): boolean =>
    spec.method === "btree" && spec.predicate === null && spec.keys[0]?.column === column;

/**
 * The btree a foreign-key column gets when nothing else already leads with it.
 *
 * Postgres creates the index a foreign key *references* (the target's primary
 * key) and never the one on the column *holding* it. Every read from the other
 * side of the link filters on that column — a `hasMany`/`hasOne` include, a
 * nested listing (`/authors/5/posts`, page and count), the reverse side of a
 * many-to-many — and so does the `ON DELETE` check when a target row goes. With
 * no index each of those is a sequential scan of the child table: measured at
 * 13 ms for 25 parents over 100k children, and about 250 ms per nested listing
 * at a million.
 *
 * Named by {@link deriveIndexName} like every other index, so it is a
 * Corabase-managed name (`_ix_<fingerprint>`), it is in the Atlas diff, and it
 * is byte-for-byte the name an author's own plain index on the column would
 * derive. That identity is what makes the derived index and a declared one the
 * same object rather than two.
 */
export const foreignKeyIndexSpec = (schema: string, table: string, column: string): TableIndexSpec => {
    const withoutName = {
        schema,
        table,
        method: "btree" as const,
        unique: false,
        keys: [{ column, direction: "asc" as const, nulls: "last" as const }],
        include: [],
        predicate: null,
        reason: FOREIGN_KEY_INDEX_REASON
    };
    return { ...withoutName, indexName: deriveIndexName(withoutName), derived: "foreign-key" };
};

// The pre-Corabase names, kept so code written against them still compiles.
/** @deprecated Renamed to `isCorabaseIndexName` in 0.39. */
export { isCorabaseIndexName as isRebaseIndexName };
