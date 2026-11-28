import type { IncludeSpec, LogicalCondition, TableDescriptor } from "@rebasepro/types";
import { parseCaseFoldedFieldPath, parseRelationAggregateSort, scopeGrants } from "@rebasepro/types";
import {
    includableRelations,
    IncludeSpecError,
    type IncludeNode,
    normalizeInclude,
    OrderBySpecError,
    type RelatedTables,
    relationOf,
    UNSERVED_TABLE
} from "@rebasepro/common";
import { ApiError } from "../errors";

/**
 * A narrowed credential's data scopes, held against every table a request
 * reaches through a relation — not only the table its address names.
 *
 * `data:read:posts` opens `GET /posts`. Without this, it also opened every
 * table one relation away: `?include=author` returned the `authors` rows,
 * `?author.email=like.a%` answered questions about them one predicate at a
 * time, and `orderBy=max(comments.score)` ranked by a table the key was
 * never given. Writes the same way: `POST /posts { tags: [1, 2] }` writes the
 * tags' links, and `PATCH /threads/1 { replies: [7] }` moves reply 7.
 *
 * The rule is the one the nested routes already apply to every table on
 * their path: a relation reached is a table addressed, so the key must hold
 * the scope for it.
 *
 * - **Reads** — every relation an `include` loads (at every depth, and every
 *   relation of the table for `include=*`), every relation a filter path
 *   steps through (`author.email`, `author.company.name`), a filter naming a
 *   to-many relation outright, and every relation a sort aggregates
 *   (`count(comments)`): `data:read:<target>`.
 * - **Writes** — a relation named in a write body that writes rows or links
 *   of its target — a `hasOne` / `hasMany` (the target's foreign key), a
 *   `manyToMany` or `via` link list (the links, `_pivot` included), a to-one
 *   `via` (the target's join column) — needs `data:write:<target>`.
 *   A `belongsTo` needs nothing beyond the table's own scope: `{ author: 7 }`
 *   is folded onto the foreign-key column and is the same write as
 *   `{ authorId: 7 }`. Holding one spelling to a scope on `authors` and not the
 *   other would be no rule at all, and holding both would refuse every
 *   ordinary foreign-key write by a key scoped to this table alone.
 *
 * One definition for both request boundaries: the REST routes and the
 * realtime socket (`@rebasepro/server-postgres`) call the same functions.
 * Only ever refuses a narrowed credential; a person's own session holds the
 * whole data plane and RLS decides its rows.
 *
 * @module
 */

/** A table a request reaches through a relation, and the path it took to get there. */
export interface RelationReach {
    /** The target table's slug: what the scope is qualified with. */
    table: string;
    /** `posts.author`, `posts.comments.author`: how the request got there, for the message. */
    via: string;
}

/** What of a read can reach another table. Every field is read defensively: a socket frame is client JSON. */
export interface RelationReadRequest {
    where?: Record<string, unknown> | null;
    /** An `and`/`or`/`not` group ({@link LogicalCondition}), possibly malformed. */
    logical?: unknown;
    /** The sort keys, in whichever spelling arrived: `{ field }` entries, `[field, dir]` tuples, or a field name. */
    orderBy?: unknown;
    include?: IncludeSpec | null;
}

/** The slug a relation's target is scoped by, and its descriptor when this server serves it. */
function resolveTarget(target: string, lookup: RelatedTables): { slug: string; table?: TableDescriptor } {
    const found = lookup(target);
    if (found === undefined || found === UNSERVED_TABLE) return { slug: target };
    return { slug: found.slug, table: found };
}

/** Every column name a logical group compares, however deeply nested. */
function logicalColumns(logical: unknown, into: string[]): void {
    if (typeof logical !== "object" || logical === null || !("conditions" in logical)) return;
    const conditions: unknown = logical.conditions;
    if (!Array.isArray(conditions)) return;
    for (const condition of conditions) {
        if (typeof condition !== "object" || condition === null) continue;
        if ("conditions" in condition) logicalColumns(condition, into);
        else if ("column" in condition && typeof condition.column === "string") into.push(condition.column);
    }
}

/** The field names a sort names, in any of its spellings. */
function sortFields(orderBy: unknown): string[] {
    if (typeof orderBy === "string") return [orderBy];
    if (!Array.isArray(orderBy)) return [];
    const out: string[] = [];
    for (const entry of orderBy) {
        if (typeof entry === "string") out.push(entry);
        else if (Array.isArray(entry) && typeof entry[0] === "string") out.push(entry[0]);
        else if (typeof entry === "object" && entry !== null && "field" in entry && typeof entry.field === "string") out.push(entry.field);
    }
    return out;
}

class ReachCollector {
    readonly reached: RelationReach[] = [];
    private readonly seen = new Set<string>();

    constructor(private readonly lookup: RelatedTables) {}

    /** Record the target of `relationName` on `table`; answer its descriptor to keep walking, when served. */
    add(table: TableDescriptor, relationName: string, via: string): TableDescriptor | undefined {
        const relation = relationOf(table, relationName);
        if (!relation) return undefined;
        const target = resolveTarget(relation.target, this.lookup);
        const path = `${via}.${relationName}`;
        const key = `${target.slug}\u0000${path}`;
        if (!this.seen.has(key)) {
            this.seen.add(key);
            this.reached.push({ table: target.slug, via: path });
        }
        return target.table;
    }

    /**
     * A filter key: a relation path steps into its target (`author.email`,
     * `author.company.name`); a to-many relation named outright reads its
     * target. A `belongsTo` named outright is its own foreign key, a column
     * of this table; a JSON path and a case fold read the column they start in.
     */
    filterKey(table: TableDescriptor, name: string, via: string): void {
        const folded = parseCaseFoldedFieldPath(name);
        const key = folded ? folded.field : name;
        const arrow = key.indexOf("->");
        const dot = key.indexOf(".");
        if (dot > 0 && (arrow < 0 || dot < arrow)) {
            const head = key.slice(0, dot);
            const target = this.add(table, head, via);
            if (target) this.filterKey(target, key.slice(dot + 1), `${via}.${head}`);
            return;
        }
        if (arrow >= 0) return;
        const relation = relationOf(table, key);
        if (relation && relation.kind !== "belongsTo") this.add(table, key, via);
    }

    /** A sort key: a relation aggregate (`count(comments)`, `max(staff.salary)`) reads its target; so does a relation path. */
    sortKey(table: TableDescriptor, field: string, via: string): void {
        const aggregate = parseRelationAggregateSort(field);
        if (aggregate) {
            this.add(table, aggregate.relation, via);
            return;
        }
        if (!field.includes("(")) this.filterKey(table, field, via);
    }

    request(table: TableDescriptor, request: RelationReadRequest, via: string): void {
        const filtered: string[] = [];
        if (typeof request.where === "object" && request.where !== null && !Array.isArray(request.where)) {
            filtered.push(...Object.keys(request.where));
        }
        logicalColumns(request.logical, filtered);
        for (const name of filtered) this.filterKey(table, name, via);
        for (const field of sortFields(request.orderBy)) this.sortKey(table, field, via);
        if (request.include !== undefined && request.include !== null) {
            const include = normalizeIncludeForScopes(request.include);
            if (include?.wildcard) {
                for (const name of includableRelations(table)) this.add(table, name, via);
            }
            if (include) this.includeTree(table, include.tree, via);
        }
    }

    private includeTree(table: TableDescriptor, tree: Record<string, IncludeNode>, via: string): void {
        for (const [name, node] of Object.entries(tree)) {
            const target = this.add(table, name, via);
            if (!target) continue;
            const path = `${via}.${name}`;
            this.request(target, { where: node.where, logical: node.logical, orderBy: node.orderBy }, path);
            this.includeTree(target, node.children, path);
        }
    }
}

/** The include tree, with a malformed spelling answered as the 400 the query parser gives it. */
function normalizeIncludeForScopes(include: IncludeSpec): ReturnType<typeof normalizeInclude> {
    try {
        return normalizeInclude(include);
    } catch (e) {
        if (e instanceof IncludeSpecError) throw ApiError.badRequest(e.message, e.code);
        if (e instanceof OrderBySpecError) throw ApiError.badRequest(`Invalid \`include\`: ${e.message}`, "INVALID_INCLUDE");
        throw e;
    }
}

/**
 * Every table a read of `table` reaches through a relation: its includes (at
 * every depth), its filter paths and its relation-aggregate sorts. A relation
 * whose target this server does not serve is still listed, by the slug the
 * relation names, so a check over the list fails closed.
 *
 * `table` itself is not listed unless a relation leads back to it.
 */
export function tablesReachedByRead(
    request: RelationReadRequest,
    table: TableDescriptor,
    lookup: RelatedTables
): RelationReach[] {
    const collector = new ReachCollector(lookup);
    collector.request(table, request, table.slug);
    return collector.reached;
}

/** A table a write body writes rows or links of through a relation key: it needs `data:write` there. */
export type RelationWriteReach = RelationReach;

/**
 * Every table a write body writes through a relation key. A `belongsTo` is
 * not listed: it sets this row's own foreign key (see the module docs).
 */
export function tablesReachedByWrite(
    values: Record<string, unknown>,
    table: TableDescriptor,
    lookup: RelatedTables
): RelationWriteReach[] {
    const out: RelationWriteReach[] = [];
    for (const [key, value] of Object.entries(values)) {
        if (value === undefined) continue;
        const relation = relationOf(table, key);
        if (!relation || relation.kind === "belongsTo") continue;
        out.push({ table: resolveTarget(relation.target, lookup).slug, via: `${table.slug}.${key}` });
    }
    return out;
}

/** A scope a narrowed credential lacks on a table its request reaches through a relation. */
export interface MissingRelationScope {
    /** `data:read:authors`: what the credential needs. */
    requiredScope: string;
    /** `posts.author`: the relation path that reached the table. */
    relation: string;
    /** The refusal, worded as `enforceApiKeyPermission` words one, naming the relation. */
    message: string;
}

function missing(scope: string, reach: RelationReach): MissingRelationScope {
    return {
        requiredScope: `${scope}:${reach.table}`,
        relation: reach.via,
        message: `This credential does not hold "${scope}" for table "${reach.table}", which this request reaches through ` +
            `the relation '${reach.via}'. A key needs "${scope}" or "${scope}:${reach.table}".`
    };
}

/**
 * The first `data:read` a narrowed credential lacks on a table its read
 * reaches through a relation, or `undefined`. `held` is `undefined` for a
 * session that is not narrowed, which never lacks one. For a door that answers
 * in its own error type (MCP); REST and the socket use {@link assertRelationReadScopes}.
 */
export function missingRelationReadScope(
    held: readonly string[] | undefined,
    request: RelationReadRequest,
    table: TableDescriptor,
    lookup: RelatedTables
): MissingRelationScope | undefined {
    if (!held) return undefined;
    const reach = tablesReachedByRead(request, table, lookup).find(entry => !scopeGrants(held, "data:read", entry.table));
    return reach ? missing("data:read", reach) : undefined;
}

/** The first `data:write` a narrowed credential lacks on a table its write body reaches through a relation key, or `undefined`. */
export function missingRelationWriteScope(
    held: readonly string[] | undefined,
    values: Record<string, unknown>,
    table: TableDescriptor,
    lookup: RelatedTables
): MissingRelationScope | undefined {
    if (!held) return undefined;
    const reach = tablesReachedByWrite(values, table, lookup).find(entry => !scopeGrants(held, "data:write", entry.table));
    return reach ? missing("data:write", reach) : undefined;
}

function refuse(found: MissingRelationScope | undefined): void {
    if (found) throw new ApiError(403, "SCOPE_MISSING", found.message, { requiredScope: found.requiredScope, relation: found.relation });
}

/**
 * Refuse, with 403 `SCOPE_MISSING`, a read by a narrowed credential that
 * reaches through a relation a table it holds no `data:read` for.
 */
export function assertRelationReadScopes(
    held: readonly string[] | undefined,
    request: RelationReadRequest,
    table: TableDescriptor,
    lookup: RelatedTables
): void {
    refuse(missingRelationReadScope(held, request, table, lookup));
}

/**
 * Refuse, with 403 `SCOPE_MISSING`, a write by a narrowed credential whose
 * body writes, through a relation key, a table it holds no `data:write` for.
 */
export function assertRelationWriteScopes(
    held: readonly string[] | undefined,
    values: Record<string, unknown>,
    table: TableDescriptor,
    lookup: RelatedTables
): void {
    refuse(missingRelationWriteScope(held, values, table, lookup));
}

/**
 * The scopes a request's credential narrows it to, or `undefined` for a
 * session that is not narrowed. Read off the Hono context's `scopes`.
 */
export function narrowedScopes(c: { get: (key: "scopes") => unknown }): string[] | undefined {
    const narrowed = c.get("scopes");
    if (!Array.isArray(narrowed)) return undefined;
    return narrowed.filter((entry): entry is string => typeof entry === "string");
}
