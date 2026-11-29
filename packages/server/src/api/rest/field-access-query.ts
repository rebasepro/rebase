import type { IncludeSpec, TableDescriptor } from "@rebasepro/types";
import { type FilterCondition, type LogicalCondition, parseCaseFoldedFieldPath, parseRelationAggregateSort } from "@rebasepro/types";
import {
    apiHiddenKeys,
    type FieldViewer,
    includableRelations,
    type IncludeNode,
    normalizeInclude,
    queryableColumnKeys,
    relationOf,
    restrictedKeys,
    type UnknownFieldAnswer,
    unknownAggregateField,
    unknownFilterField,
    unknownIncludeRelation,
    unknownOrderByField,
    unknownProjectionField,
    unknownRelationTargetField,
    unknownVectorProperty,
    vectorColumnKeys,
    UNSERVED_TABLE,
    type RelatedTables
} from "@rebasepro/common";
import { ApiError } from "../errors";

/**
 * The tables a read's relations reach, by slug or SQL name: the REST layer's
 * served tables, or a driver's lookup, which also says which tables it does
 * not serve (`UNSERVED_TABLE`, closing every `via` through one).
 */
type TableLookup = RelatedTables;

/**
 * A read may not name a field the caller cannot read.
 *
 * The strip in the row pipeline is what keeps the *value* off the wire. This is
 * the other half, and without it the value is still readable one bit at a time:
 * `?salary=gt.100000` returns the rows whose withheld salary is above 100k, and
 * `?orderBy=salary` returns them in order of it. A column no response can carry
 * has to be a column no query can interrogate, or the read rule is decoration.
 *
 * The refusal names a field restricted by role. That is deliberate and it is
 * not a leak: the published OpenAPI lists every property of every collection,
 * including the ones a given caller cannot read, because the document is one
 * document and is served off the app rather than off the authenticated data
 * router. Hiding the name here would protect nothing and would answer a
 * caller's genuine typo with "unknown field", sending them to look for a
 * spelling mistake that is not there. Those field *names* are public; their
 * *values* are not.
 *
 * An `excludeFromApi` field is the exception, because its name is *not*
 * public: OpenAPI, `list_collections` and the generated SDK all leave it out.
 * "`email` is not readable on `authors`" would confirm the one thing those hide,
 * so a filter, sort, projection, include, aggregate or vector search naming one
 * is answered as one naming a field that does not exist — built by the functions the driver answers a
 * typo with (`@rebasepro/common`'s `unknown-field`), so the two answers are the
 * same bytes. See {@link assertNoHiddenNames}.
 *
 * @module
 */

/**
 * The roles behind a request, as a viewer a field rule can judge.
 *
 * Never `undefined`, and that is the point. `undefined` means the trusted server
 * plane in {@link FieldViewer}, which satisfies every non-empty role list — so
 * returning it for a request that merely has no `user` on the context would
 * hand an unauthenticated caller every field in the database. The auth
 * middleware scopes such a request's driver as `roles: ["anon"]` but sets no
 * `user`, so the fallback here has to be the same list the driver was scoped
 * with, not nothing.
 *
 * @param c anything carrying the Hono context's `get` — the batch route passes a
 *          shim rather than the context itself, exactly as the API-key
 *          permission check does.
 */
export function requestViewer(c: { get: (key: "user") => unknown }): FieldViewer {
    const user = c.get("user") as { roles?: readonly string[] } | undefined;
    return { roles: user?.roles ?? ANON_ROLES };
}

/** What the auth middleware scopes an unauthenticated request's driver with. */
const ANON_ROLES: readonly string[] = Object.freeze(["anon"]);

/** Which query parameter a refused field arrived in, for the message. */
type Where = "filter" | "orderBy" | "fields" | "select" | "groupBy" | "vector_search";

const WHERE_LABEL: Record<Where, string> = {
    filter: "a filter",
    orderBy: "`orderBy`",
    fields: "`fields`",
    select: "`select`",
    groupBy: "`groupBy`",
    vector_search: "`vector_search`"
};

/** Every column a logical group compares, however deeply nested. */
function logicalColumns(logical: LogicalCondition | undefined, into: string[]): void {
    if (!logical?.conditions) return;
    for (const condition of logical.conditions) {
        if ("conditions" in condition) logicalColumns(condition as LogicalCondition, into);
        else if ((condition as FilterCondition).column) into.push((condition as FilterCondition).column);
    }
}

/**
 * The bare column an `orderBy` key names, or `undefined` for one that is not a
 * column at all.
 *
 * A sort key may be a relation aggregate (`comments.count()`) or one of the
 * computed keys a search adds (`_score`, `_distance`). Neither is a property of
 * this collection, so neither is a field this rule has anything to say about;
 * the field it *would* have named is checked by the same walk one level down
 * when the driver resolves the relation.
 */
function orderByColumn(field: string): string | undefined {
    if (field.startsWith("_")) return undefined;
    if (field.includes("(") || field.includes(".")) return undefined;
    return field;
}

/**
 * Refuse the request when any of `names` is a field this caller cannot read.
 *
 * Exported so the aggregate route — whose `select` and `groupBy` are parsed
 * outside `parseQueryOptions` — applies the identical rule. `count(*)` over a
 * withheld column is the same disclosure as reading it, one predicate at a time.
 */
export function assertReadableFields(
    names: readonly (string | undefined)[],
    table: TableDescriptor,
    viewer: FieldViewer | undefined,
    where: Where,
    /** The other tables, so a relation is judged by every column its join reads. */
    lookup?: TableLookup
): void {
    if (names.length === 0) return;
    const { refused } = restrictedKeys(table, viewer, "read", lookup);
    if (refused.size === 0) return;
    // A private name is answered as an unknown one, by `assertNoHiddenNames`
    // or `assertNoHiddenAggregateNames`, never here.
    const hidden = apiHiddenKeys(table, lookup);

    const named = [...new Set(names.filter((n): n is string =>
        n !== undefined && refused.has(n) && !hidden.has(n)))];
    if (named.length === 0) return;

    throw ApiError.badRequest(
        `${named.map(f => `'${f}'`).join(", ")} ${named.length > 1 ? "are" : "is"} not readable ` +
        `on table '${table.slug}' with your roles, so ${named.length > 1 ? "they" : "it"} cannot be used in ` +
        `${WHERE_LABEL[where]}.`,
        "FIELD_NOT_READABLE",
        {
            collection: table.slug,
            fields: named,
            violations: named.map(field => ({
                field,
                code: "access",
                message: `'${field}' is not readable with your roles.`
            }))
        }
    );
}

/**
 * The whole of a parsed read request, checked in one pass.
 *
 * One call rather than five, because five call sites is five chances to add a
 * sixth query parameter and forget it — which is exactly how `?or=` came to be
 * parsed and then dropped by the list route.
 */
export function assertQueryFieldsReadable(
    options: {
        where?: Record<string, unknown>;
        logical?: LogicalCondition;
        orderBy?: { field: string }[];
        fields?: string[];
        include?: IncludeSpec;
        vectorSearch?: { property: string };
    },
    table: TableDescriptor,
    viewer: FieldViewer | undefined,
    lookup: TableLookup
): void {
    const filtered = assertRestrictedFieldsUnused(options, table, viewer, lookup);

    // After every refusal, as the driver's unknown-field answers come after
    // them: a hidden name is a typo the driver has not reached yet.
    const include = options.include !== undefined ? normalizeInclude(options.include) : undefined;
    assertNoHiddenNames({ ...options, filtered, include: include?.tree }, table, lookup);
}

/**
 * The aggregate route's `select` and `groupBy`, which it parses itself: an
 * `excludeFromApi` name there is answered exactly as the driver answers a
 * column that does not exist. Walked in the driver's order — each aggregate's
 * field, then each group key — and the first hidden *or* unknown name gets the
 * answer, so a typo before a hidden name is still the one named.
 */
export function assertNoHiddenAggregateNames(
    aggregates: readonly { fn: string; field?: string }[],
    groupBy: readonly string[],
    table: TableDescriptor
): void {
    const hidden = apiHiddenKeys(table);
    if (hidden.size === 0) return;
    const asked = [
        ...aggregates.flatMap(({ fn, field }) => field === undefined ? [] : [{ name: field, forWhat: `${fn}()` }]),
        ...groupBy.map(name => ({ name, forWhat: "groupBy" }))
    ];
    if (!asked.some(({ name }) => hidden.has(name))) return;
    const valid = queryableColumnKeys(table);
    const known = (name: string) => !hidden.has(name) && valid.includes(name);
    for (const { name, forWhat } of asked) {
        if (known(name)) continue;
        const answer = unknownAggregateField(name, forWhat, valid);
        throw ApiError.badRequest(answer.message, answer.code, answer.details);
    }
}

/**
 * Refuse every field restricted by role that the read names, at every level of
 * its include tree. Returns the filter's column names, for the hidden pass.
 */
function assertRestrictedFieldsUnused(
    options: Parameters<typeof assertQueryFieldsReadable>[0],
    table: TableDescriptor,
    viewer: FieldViewer | undefined,
    lookup: TableLookup
): string[] {
    const filtered: string[] = [];
    if (options.where) filtered.push(...Object.keys(options.where));
    logicalColumns(options.logical, filtered);
    assertReadableFields(filtered.map(filterHead), table, viewer, "filter", lookup);
    assertRelationPathsReadable(filtered, table, viewer, lookup);

    assertReadableFields(
        (options.orderBy ?? []).map(entry => orderByColumn(entry.field)),
        table, viewer, "orderBy", lookup
    );
    assertAggregateSortsReadable(options.orderBy ?? [], table, viewer, lookup);

    assertReadableFields(options.fields ?? [], table, viewer, "fields", lookup);

    // A similarity search reads the vector it ranks by: `_distance` from a
    // point the caller chose is a measurement of it, enough of them locate it,
    // and `vector_threshold` alone answers "is it within r of here".
    assertReadableFields(
        options.vectorSearch ? [options.vectorSearch.property] : [],
        table, viewer, "vector_search"
    );

    const include = options.include !== undefined ? normalizeInclude(options.include) : undefined;
    if (include) assertIncludeFieldsReadable(include.tree, table, viewer, lookup);
    return filtered;
}

/** The table a relation of `table` points at, when the relation exists and its target is described. */
function relationTarget(table: TableDescriptor, name: string, lookup: TableLookup): TableDescriptor | undefined {
    const relation = relationOf(table, name);
    const target = relation ? lookup(relation.target) : undefined;
    return target === UNSERVED_TABLE ? undefined : target;
}

/**
 * The field a filter key reads on *this* collection: the column before a JSON
 * path's first arrow (`metadata->theme` reads `metadata`), the relation before
 * a relation path's dot (`author.email` reads `author`), the column a case
 * fold folds (`lower(email)` reads `email`), the key itself otherwise. A key
 * that is a property outright wins, as the driver resolves it.
 */
function filterHead(name: string): string {
    const folded = parseCaseFoldedFieldPath(name);
    if (folded) return folded.field;
    const arrow = name.indexOf("->");
    if (arrow > 0) return name.slice(0, arrow);
    const dot = name.indexOf(".");
    if (dot > 0) return name.slice(0, dot);
    return name;
}

/**
 * `orderBy=max(staff.salary)` ranks the parents by the target's `salary` — the
 * same reading `orderBy=salary` on `staff` is — so the aggregated field is
 * judged by the target's rule. Whether the relation itself may be read is the
 * driver's check (`assertRelationReadable`), which runs on every door.
 */
function assertAggregateSortsReadable(
    orderBy: readonly { field: string }[],
    table: TableDescriptor,
    viewer: FieldViewer | undefined,
    lookup: TableLookup
): void {
    for (const { field } of orderBy) {
        const spec = parseRelationAggregateSort(field);
        if (!spec?.field) continue;
        const target = relationTarget(table, spec.relation, lookup);
        if (!target) continue;
        assertReadableFields([spec.field], target, viewer, "orderBy", lookup);
    }
}

/**
 * `?author.salary=gt.100000` reads the target's `salary`, a row at a time, as
 * `?salary=gt.100000` on `authors` would — so it is judged by the target's
 * rule. Only a path whose first segment is a relation here; anything else is
 * the driver's to refuse.
 */
function assertRelationPathsReadable(
    filtered: readonly string[],
    table: TableDescriptor,
    viewer: FieldViewer | undefined,
    lookup: TableLookup
): void {
    for (const name of filtered) {
        const dot = name.indexOf(".");
        if (dot <= 0 || name.indexOf("->") >= 0) continue;
        const target = relationTarget(table, name.slice(0, dot), lookup);
        if (!target) continue;
        // Each hop is judged on the table it starts from, as the first was
        // above: a readable relation reached through one the caller may not
        // read is not reachable (`?author.handledCases.title=…`).
        const rest = name.slice(dot + 1);
        assertReadableFields([filterHead(rest)], target, viewer, "filter", lookup);
        assertRelationPathsReadable([rest], target, viewer, lookup);
    }
}

/**
 * Answer a read naming an `excludeFromApi` field — or relation — exactly as the
 * driver answers a read naming a field that does not exist.
 *
 * The names are walked in the order the driver resolves them — the `fields`
 * projection, then the filter, then the sort, then each include, parent before
 * child — and the first that is hidden *or* unknown gets the answer. Answering
 * only the hidden one would still tell the two apart: with `?aaa=x&email=x` the
 * driver names `aaa` when `email` does not exist, so this has to as well.
 *
 * A request naming nothing hidden is left alone entirely, so the driver stays
 * the only one answering ordinary typos.
 */
function assertNoHiddenNames(
    options: {
        filtered: string[];
        orderBy?: { field: string }[];
        fields?: string[];
        include?: Record<string, IncludeNode>;
        vectorSearch?: { property: string };
    },
    table: TableDescriptor,
    lookup: TableLookup
): void {
    const hidden = apiHiddenKeys(table, lookup);
    // Not gated on this table's own hidden set: `posts?author.ssn=…` names a
    // private column of the *target*, and `posts` may hide nothing at all.
    // `nameShape` judges a relation path against its target; with nothing
    // hidden anywhere, nothing below throws.
    const asked: { kind: "fields" | "filter" | "orderBy"; name: string }[] = [
        ...(options.fields ?? []).map(name => ({ kind: "fields" as const, name })),
        ...options.filtered.map(name => ({ kind: "filter" as const, name })),
        ...(options.orderBy ?? []).flatMap(entry => {
            const name = orderByColumn(entry.field);
            return name === undefined ? [] : [{ kind: "orderBy" as const, name }];
        })
    ];
    const shapes = asked.map(({ kind, name }) => ({ kind, name, shape: nameShape(name, table, hidden, lookup) }));
    const vectorHidden = options.vectorSearch !== undefined && hidden.has(options.vectorSearch.property);
    if (vectorHidden || shapes.some(entry => entry.shape.hidden)) {
        for (const { kind, name, shape } of shapes) {
            if (shape.known && !shape.hidden) continue;
            const answer = unknownAnswer(kind, name, shape, table);
            throw ApiError.badRequest(answer.message, answer.code, answer.details);
        }
    }
    if (vectorHidden && options.vectorSearch) {
        const answer = unknownVectorProperty(options.vectorSearch.property, vectorColumnKeys(table));
        throw ApiError.badRequest(answer.message, answer.code, answer.details);
    }

    for (const [key, node] of Object.entries(options.include ?? {})) {
        if (hidden.has(key)) {
            const answer = unknownIncludeRelation(key, table.slug, includableRelations(table));
            throw ApiError.badRequest(answer.message, answer.code, answer.details);
        }
        const target = relationTarget(table, key, lookup);
        if (!target) continue;
        const filtered: string[] = [];
        if (node.where) filtered.push(...Object.keys(node.where));
        logicalColumns(node.logical, filtered);
        assertNoHiddenNames({
            filtered,
            orderBy: node.orderBy?.map(([field]) => ({ field })),
            fields: node.fields,
            include: node.children
        }, target, lookup);
    }
}

/**
 * What a name in a read resolves to, as far as a collection can say without its
 * table: `hidden` when it reaches an `excludeFromApi` field or relation, `known`
 * when it names something the driver will resolve. A relation path
 * (`author.email`) carries its relation, to be answered about the target.
 */
type NameShape = {
    hidden: boolean;
    known: boolean;
    path?: { relationKey: string; fieldKey: string; target: TableDescriptor };
};

function nameShape(name: string, table: TableDescriptor, hidden: ReadonlySet<string>, lookup: TableLookup): NameShape {
    if (hidden.has(name)) return { hidden: true, known: false };
    const columns = new Set(queryableColumnKeys(table));
    if (columns.has(name) || relationOf(table, name) !== undefined) return { hidden: false, known: true };

    // `lower(email)`: the column it folds is what it names.
    const folded = parseCaseFoldedFieldPath(name);
    if (folded) return { hidden: hidden.has(folded.field), known: columns.has(folded.field) };

    // `metadata->theme`: the column before the first arrow is what it names.
    const arrow = name.indexOf("->");
    if (arrow > 0) {
        const head = name.slice(0, arrow);
        return { hidden: hidden.has(head), known: columns.has(head) };
    }

    // `author.email`: a field of the relation's target.
    const dot = name.indexOf(".");
    if (dot > 0) {
        const relationKey = name.slice(0, dot);
        const fieldKey = name.slice(dot + 1);
        if (hidden.has(relationKey)) return { hidden: true, known: false };
        const target = relationTarget(table, relationKey, lookup);
        if (!target) return { hidden: false, known: false };
        const targetHidden = apiHiddenKeys(target, lookup);
        const path = { relationKey, fieldKey, target };
        if (targetHidden.has(fieldKey) || targetHidden.has(fieldKey.split(".")[0])) return { hidden: true, known: false, path };
        const known = queryableColumnKeys(target).includes(fieldKey) || relationOf(target, fieldKey) !== undefined;
        return { hidden: false, known, path };
    }
    return { hidden: false, known: false };
}

function unknownAnswer(
    kind: "fields" | "filter" | "orderBy",
    name: string,
    shape: NameShape,
    table: TableDescriptor
): UnknownFieldAnswer {
    const slug = table.slug;
    if (kind === "fields") return unknownProjectionField(name, slug, queryableColumnKeys(table));
    if (kind === "orderBy") return unknownOrderByField(name, slug, queryableColumnKeys(table));
    if (shape.path) {
        return unknownRelationTargetField(
            { field: name, relationKey: shape.path.relationKey, fieldKey: shape.path.fieldKey },
            { slug: shape.path.target.slug, validFields: queryableColumnKeys(shape.path.target) },
            slug
        );
    }
    return unknownFilterField(name, slug, queryableColumnKeys(table));
}

/**
 * Every relation an `include` loads, judged like the read it is part of.
 *
 * An include's own `where`, `logical`, `orderBy` and `fields` read the columns
 * of the relation's *target*: `?include={"staff":{"where":{"salary":[">",100000]}}}`
 * answers which departments employ someone paid over 100k, and `orderBy` with a
 * `limit` of one names who — while `?salary=gt.100000` on `staff` itself is
 * refused. So each node is checked against its target's rules, level by level.
 *
 * A name that is not a relation of the collection is skipped rather than
 * refused here: the driver refuses it with a 400 naming the relations there
 * are, and loads nothing for it. Looked up by exact key, as the driver does, so
 * both judge the same relation.
 */
function assertIncludeFieldsReadable(
    tree: Record<string, IncludeNode>,
    table: TableDescriptor,
    viewer: FieldViewer | undefined,
    lookup: TableLookup
): void {
    for (const [key, node] of Object.entries(tree)) {
        const target = relationTarget(table, key, lookup);
        if (!target) continue;
        assertRestrictedFieldsUnused({
            where: node.where,
            logical: node.logical,
            orderBy: node.orderBy?.map(([field]) => ({ field })),
            fields: node.fields
        }, target, viewer, lookup);
        assertIncludeFieldsReadable(node.children, target, viewer, lookup);
    }
}
