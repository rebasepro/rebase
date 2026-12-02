/**
 * Shared vocabulary for the checks.
 *
 * Everything here is about answering one question honestly: *can an untrusted
 * caller actually reach this object?* A finding that cannot answer it becomes
 * noise, and noise is what gets a tool like this uninstalled — so the helpers
 * below err towards "no" whenever the catalog is ambiguous.
 */
import type { DbForeignKey, DbGrant, DbPolicy, DbRelation, DbRole, DbSnapshot, Finding, PolicyCommand, Severity } from "../types";

export const SEVERITY_ORDER: Severity[] = ["info", "low", "medium", "high", "critical"];

export const docsFor = (id: string): string => `https://corabase.dev/docs/rls-check#${id}`;

export type Privilege = DbGrant["privileges"][number];

/** The privileges that actually move data. TRUNCATE/REFERENCES/TRIGGER are not exposure. */
export const DML: Privilege[] = ["SELECT", "INSERT", "UPDATE", "DELETE"];
export const WRITE_PRIVILEGES: Privilege[] = ["INSERT", "UPDATE", "DELETE"];

/** Roles a caller reaches without ever authenticating. */
export const ANONYMOUS_ROLES = ["public", "anon", "web_anon"];

export const isPublicRole = (role: string): boolean => role.toLowerCase() === "public";
export const sameRole = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

// ---------------------------------------------------------------------------
// Lookups
// ---------------------------------------------------------------------------

/**
 * The snapshot's arrays, grouped by a key, built once per array.
 *
 * Every check asks "the grants / relation / policies of *this* table", once
 * per table and per exposed role, and the sort asks it inside its comparator.
 * Answered by walking the whole array, a 20,000-table catalog took 81 s of
 * JavaScript after 0.4 s of introspection. Grouped once, the same scan is
 * linear.
 *
 * Keyed on the array itself, so a snapshot built by hand in a test gets its own
 * index, and on its length, so an array pushed to after a first lookup is
 * re-indexed rather than answered stale. A snapshot is otherwise read-only once
 * the checks run on it — which they always assumed.
 */
type Index<T> = { length: number; groups: Map<string, T[]> };

function grouped<T>(cache: WeakMap<readonly T[], Index<T>>, items: readonly T[], key: (item: T) => string): Map<string, T[]> {
    const hit = cache.get(items);
    if (hit && hit.length === items.length) return hit.groups;

    const groups = new Map<string, T[]>();
    for (const item of items) {
        const k = key(item);
        const list = groups.get(k);
        if (list) list.push(item);
        else groups.set(k, [item]);
    }
    cache.set(items, { length: items.length, groups });
    return groups;
}

/** A NUL cannot appear in a Postgres identifier, so it cannot make two pairs collide. */
const pairKey = (schema: string, name: string): string => `${schema}\u0000${name}`;

const RELATIONS = new WeakMap<readonly DbRelation[], Index<DbRelation>>();
const GRANTS = new WeakMap<readonly DbGrant[], Index<DbGrant>>();
const POLICIES = new WeakMap<readonly DbPolicy[], Index<DbPolicy>>();
const FOREIGN_KEYS = new WeakMap<readonly DbForeignKey[], Index<DbForeignKey>>();
const ROLES = new WeakMap<readonly DbRole[], Index<DbRole>>();
type SchemaUsage = NonNullable<DbSnapshot["schemaUsage"]>[number];
const SCHEMA_USAGE = new WeakMap<readonly SchemaUsage[], Index<SchemaUsage>>();

/** Every grant on one relation, in snapshot order. */
export function grantsOn(snapshot: DbSnapshot, schema: string, table: string): readonly DbGrant[] {
    return grouped(GRANTS, snapshot.grants, (g) => pairKey(g.schema, g.table)).get(pairKey(schema, table)) ?? [];
}

/** The foreign keys declared on one table, in snapshot order. */
export function foreignKeysOf(snapshot: DbSnapshot, schema: string, table: string): readonly DbForeignKey[] {
    return grouped(FOREIGN_KEYS, snapshot.foreignKeys, (fk) => pairKey(fk.schema, fk.table)).get(pairKey(schema, table)) ?? [];
}

/** A role by name, compared the way {@link sameRole} compares. */
export function roleNamed(snapshot: DbSnapshot, name: string): DbRole | undefined {
    return grouped(ROLES, snapshot.roles, (r) => r.name.toLowerCase()).get(name.toLowerCase())?.[0];
}

// ---------------------------------------------------------------------------
// Roles
// ---------------------------------------------------------------------------

/**
 * Every role whose grants `role` actually receives: itself, PUBLIC, and the
 * transitive closure of its memberships.
 *
 * Skipping the closure is the specific way this class of tool produces false
 * *negatives* on the databases that were configured most carefully — a shop
 * that grants to `app_reader` and makes `anon` a member of it looks clean to a
 * checker that only compares grantee names.
 */
export function rolesUsableBy(snapshot: DbSnapshot, role: string): Set<string> {
    const out = new Set<string>(["public", role.toLowerCase()]);
    const def = roleNamed(snapshot, role);
    for (const m of def?.memberOf ?? []) out.add(m.toLowerCase());
    return out;
}

/**
 * Can `role` name objects in `schema` at all?
 *
 * Without USAGE on the schema a role gets "permission denied for schema" before
 * any table privilege is looked at, so a grant on a table there reaches
 * nothing. Unknown — the read failed, or the schema has no record — counts as
 * yes: a scanner that cannot tell must report, not stay quiet.
 */
export function hasSchemaUsage(snapshot: DbSnapshot, schema: string, role: string): boolean {
    if (!snapshot.schemaUsage) return true;
    const holders = grouped(SCHEMA_USAGE, snapshot.schemaUsage, (u) => u.schema).get(schema);
    if (!holders) return true;
    const via = rolesUsableBy(snapshot, role);
    return holders.some((u) => via.has(u.grantee.toLowerCase()));
}

/**
 * Privileges `role` effectively holds on a relation, memberships included —
 * and none at all when it cannot use the relation's schema.
 */
export function effectivePrivileges(
    snapshot: DbSnapshot,
    schema: string,
    table: string,
    role: string
): Set<Privilege> {
    const out = new Set<Privilege>();
    if (!hasSchemaUsage(snapshot, schema, role)) return out;
    const via = rolesUsableBy(snapshot, role);
    for (const g of grantsOn(snapshot, schema, table)) {
        if (!via.has(g.grantee.toLowerCase())) continue;
        for (const p of g.privileges) out.add(p);
    }
    return out;
}

/**
 * Which exposed roles hold at least one of `wanted` on this relation, and which.
 * Returns an empty array when nothing untrusted can touch it — the signal that
 * a finding would be noise.
 */
export function exposedGrantees(
    snapshot: DbSnapshot,
    schema: string,
    table: string,
    wanted: Privilege[] = DML
): { role: string; privileges: Privilege[] }[] {
    const out: { role: string; privileges: Privilege[] }[] = [];
    for (const role of snapshot.exposedRoles) {
        const held = effectivePrivileges(snapshot, schema, table, role);
        const hit = wanted.filter((p) => held.has(p));
        if (hit.length > 0) out.push({ role, privileges: hit });
    }
    return out;
}

/** Does this policy's TO list name a role an untrusted caller arrives as? */
export function policyTargetsExposedRole(snapshot: DbSnapshot, policy: DbPolicy): string[] {
    const hits: string[] = [];
    for (const target of policy.roles) {
        if (isPublicRole(target)) {
            hits.push("PUBLIC");
            continue;
        }
        // A policy TO `app_reader` applies to `anon` when anon inherits it.
        for (const exposed of snapshot.exposedRoles) {
            if (isPublicRole(exposed)) continue;
            if (rolesUsableBy(snapshot, exposed).has(target.toLowerCase())) {
                hits.push(exposed);
                break;
            }
        }
    }
    return [...new Set(hits)];
}

/** The privileges a policy's command is exercised with. */
export const COMMAND_PRIVILEGES: Record<PolicyCommand, Privilege[]> = {
    ALL: DML,
    SELECT: ["SELECT"],
    INSERT: ["INSERT"],
    UPDATE: ["UPDATE"],
    DELETE: ["DELETE"]
};

/**
 * The exposed callers a policy applies to *and* that can reach its table for
 * its command: {@link policyTargetsExposedRole}, kept to the roles holding a
 * privilege the command needs (and USAGE on the schema).
 *
 * A policy nobody can reach the table through is a latent problem, not an
 * exposure, and every check claims an exposure: "a caller can read every row"
 * is false for a role Postgres answers "permission denied". `PUBLIC` stays when
 * the policy is TO PUBLIC and any exposed role reaches the table.
 */
export function policyReachedBy(snapshot: DbSnapshot, policy: DbPolicy): string[] {
    const wanted = COMMAND_PRIVILEGES[policy.command] ?? DML;
    return policyTargetsExposedRole(snapshot, policy).filter((target) =>
        target === "PUBLIC"
            ? exposedGrantees(snapshot, policy.schema, policy.table, wanted).length > 0
            : wanted.some((p) => effectivePrivileges(snapshot, policy.schema, policy.table, target).has(p))
    );
}

// ---------------------------------------------------------------------------
// Relations
// ---------------------------------------------------------------------------

export const TABLE_KINDS: DbRelation["kind"][] = ["table", "partitioned_table"];

export const isTable = (r: DbRelation): boolean => TABLE_KINDS.includes(r.kind);

export function scannedTables(snapshot: DbSnapshot): DbRelation[] {
    return snapshot.relations.filter((r) => isTable(r) && snapshot.schemas.includes(r.schema));
}

/**
 * Foreign tables in the scanned schemas. Postgres cannot put row-level
 * security on one, so a grant is all that stands between it and a caller.
 */
export function scannedForeignTables(snapshot: DbSnapshot): DbRelation[] {
    return snapshot.relations.filter((r) => r.kind === "foreign_table" && snapshot.schemas.includes(r.schema));
}

export function relationAt(snapshot: DbSnapshot, schema: string, name: string): DbRelation | undefined {
    return grouped(RELATIONS, snapshot.relations, (r) => pairKey(r.schema, r.name)).get(pairKey(schema, name))?.[0];
}

export function policiesFor(snapshot: DbSnapshot, schema: string, table: string): DbPolicy[] {
    return [...(grouped(POLICIES, snapshot.policies, (p) => pairKey(p.schema, p.table)).get(pairKey(schema, table)) ?? [])];
}

export const hasColumn = (r: DbRelation, name: string): boolean =>
    r.columns.some((c) => c.name.toLowerCase() === name.toLowerCase());

/** `≈ 12,000 rows` — only ever used to convey blast radius, never severity. */
export function rowsPhrase(rel: DbRelation | undefined): string {
    if (!rel || rel.estimatedRows < 0) return "";
    if (rel.estimatedRows === 0) return " (the planner currently estimates 0 rows)";
    return ` (≈${Math.round(rel.estimatedRows).toLocaleString("en-US")} rows)`;
}

// ---------------------------------------------------------------------------
// SQL rendering for the `fix` field
// ---------------------------------------------------------------------------

/**
 * Characters that cannot sit inside a fix as themselves: a line break would
 * end the `--` comment a suggestion is printed in and run the rest of the name
 * as SQL, and the other controls are invisible or rewrite the terminal. The
 * control characters are the point, so the lint rule that objects to them is
 * off for this line.
 */
// eslint-disable-next-line no-control-regex
const UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const UNPRINTABLE_ALL = new RegExp(UNPRINTABLE.source, "g");

/**
 * A quoted identifier that is one printable token wherever a fix puts it.
 *
 * Every name here comes out of the catalog, which means out of whoever could
 * create a table, a role or a policy, and every fix is printed to be pasted
 * into psql. Doubling `"` keeps a name inside its quotes; a name with a line
 * break in it is written as a Unicode-escape identifier (`U&"a\000Ab"`), which
 * names the same object and has no line break to escape a comment with.
 */
/** Column names that usually hold the id of the row's owner, most likely first. */
export const OWNER_COLUMNS = ["user_id", "owner_id", "created_by", "author_id", "account_id"];

/**
 * The column a printed fix should scope rows by, when the table has one that
 * looks like the owner's id. Fixes named `user_id` on every table, and a table
 * without one rejected the pasted SQL.
 */
export function ownerColumnOf(rel: DbRelation | undefined): string | undefined {
    return OWNER_COLUMNS.find((name) => rel?.columns.some((c) => c.name === name));
}

export function qi(ident: string): string {
    const doubled = ident.replace(/"/g, '""');
    if (!UNPRINTABLE.test(ident)) return `"${doubled}"`;
    const escaped = doubled
        .replace(/\\/g, "\\\\")
        .replace(UNPRINTABLE_ALL, (ch) => `\\${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`);
    return `U&"${escaped}"`;
}

export const qrel = (schema: string, name: string): string => `${qi(schema)}.${qi(name)}`;
/** PUBLIC is a keyword, not an identifier — quoting it changes what it means. */
export const qrole = (role: string): string => (isPublicRole(role) ? "PUBLIC" : qi(role));

/**
 * The REVOKEs that take `privileges` on a relation away from the exposed roles:
 * one per grant that reaches them, made to the role the grant names.
 *
 * Revoking from the exposed role by name is not the same thing. A grant to
 * `app_reader` that `anon` inherits survives `REVOKE … FROM anon`, which is a
 * no-op, and a relation granted to `anon` and `authenticated` keeps the second
 * grant when the fix names only the first. Every fix that takes a grant away
 * builds it here, so applying it and rescanning clears the finding.
 */
export function revokesReaching(
    snapshot: DbSnapshot,
    schema: string,
    table: string,
    exposed: string[],
    privileges: Privilege[]
): string[] {
    const reaching = new Set(exposed.flatMap((role) => [...rolesUsableBy(snapshot, role)]));
    return grantsOn(snapshot, schema, table)
        .filter((g) => reaching.has(g.grantee.toLowerCase()))
        .map((g) => ({ grantee: g.grantee, held: privileges.filter((p) => g.privileges.includes(p)) }))
        .filter((g) => g.held.length > 0)
        .map((g) => `REVOKE ${g.held.join(", ")} ON ${qrel(schema, table)} FROM ${qrole(g.grantee)};`);
}

// ---------------------------------------------------------------------------
// Findings
// ---------------------------------------------------------------------------

export function finding(f: Omit<Finding, "docs"> & { docs?: string }): Finding {
    return { ...f, docs: f.docs ?? docsFor(f.id) };
}

export const listAnd = (items: string[]): string =>
    items.length <= 1
        ? (items[0] ?? "")
        : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;

/**
 * How to spell "the id of the current caller" in a fix suggestion, for the
 * platform this database actually is.
 *
 * Every remediation in this tool prints example SQL, and example SQL that calls
 * a function the reader's database does not have is worse than no example — it
 * looks authoritative and fails on paste. Corabase's helpers live in `cora`
 * (`rebase` before 0.40; they were in `auth` before 1.0, which is Supabase's schema and the reason
 * they moved); Supabase and PostgREST stacks have `auth.uid()`.
 *
 * `unknown` falls back to the Supabase spelling: this scanner is pointed at
 * plenty of databases Corabase did not create, and that is the wider convention.
 */
export function callerIdCall(snapshot: DbSnapshot): string {
    return snapshot.platform === "corabase" ? `${snapshot.frameworkSchema ?? "cora"}.uid()` : "auth.uid()";
}

// ---------------------------------------------------------------------------
// Corabase-managed policies
// ---------------------------------------------------------------------------

/**
 * The helper functions a Corabase deployment creates in its `cora` schema, as
 * they appear inside a policy expression. A call to one of these is the
 * strongest single signal that the policy was compiled from a table's `rls`
 * rather than written by hand.
 */
const CORABASE_HELPER_CALL = /\b(?:cora|rebase)\.(uid|roles|jwt|is_anonymous)\s*\(/i;

/**
 * `<table>_<operation>_<7 hex>` — the name Corabase derives for a rule that does
 * not carry one of its own. The hash is of the rule's *semantics*, which is why
 * editing a rule abandons the old policy instead of updating it.
 *
 * Kept in step with `isGeneratedPolicyName` in
 * `packages/server-postgres/src/security/policy-drift.ts`, which is the
 * predicate the product itself uses to decide what it owns. This package cannot
 * import it — it ships with `pg` and nothing else so that `npx` is fast — so the
 * shape is restated here and anchored to the table for the same reason it is
 * there: a name that merely looks similar is not ours to reason about.
 */
function hasGeneratedPolicyName(policy: DbPolicy): boolean {
    const table = policy.table.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`^${table}_(select|insert|update|delete|all)_[0-9a-f]{7}(_\\d+)?$`).test(policy.name);
}

/**
 * Is this policy one Corabase derives from a table's `rls` and re-applies at
 * every boot?
 *
 * It matters because the ordinary remediation — edit the policy in the database
 * — is *silently undone* on such a policy: boot drops and recreates every
 * generated policy from the table definitions, so a fix applied with SQL
 * survives exactly until the next restart. Prescribing it is worse than
 * prescribing nothing, because the operator watches the finding disappear and
 * files it as done.
 *
 * Gated on the platform as well as the shape: this scanner is pointed at plenty
 * of databases Corabase did not create, and a hash-suffixed policy name on one of
 * those is a coincidence, not a contract.
 */
export function isCorabaseManagedPolicy(snapshot: DbSnapshot, policy: DbPolicy): boolean {
    if (snapshot.platform !== "corabase") return false;
    if (CORABASE_HELPER_CALL.test(policy.using ?? "")) return true;
    if (CORABASE_HELPER_CALL.test(policy.withCheck ?? "")) return true;
    return hasGeneratedPolicyName(policy);
}

/** Where the rule that produces a managed policy is documented. */
export const RLS_DOCS = "https://corabase.dev/docs/collections/security-rules";

/**
 * The remediation for a Corabase-managed policy: change the rule it is compiled
 * from. `intent` is one clause saying what to change the rule to, in the
 * vocabulary of the check that found it.
 *
 * Deliberately contains no SQL. Every other fix in this tool is copy-pasteable
 * because pasting it works; here it would not, and an example that is reverted
 * on the next deploy teaches the wrong model of where access control lives.
 */
export function managedPolicyFix(policy: DbPolicy, intent: string): string {
    return (
        `This policy is not hand-written: Corabase compiles it from the table's \`rls\`\n` +
        `and re-applies it (drop, then create) on every boot, so a change made to the\n` +
        `policy in the database is undone the next time the runtime starts. Change the\n` +
        `rule instead:\n` +
        `  1. find the defineTable for ${qrel(policy.schema, policy.table)} — in a scaffold,\n` +
        `     under backend/schema/;\n` +
        `  2. ${intent};\n` +
        `  3. a table that says \`rls: "inherit"\` takes \`defaultRls\` from\n` +
        `     backend/schema/index.ts — a stock scaffold's unfiltered read rule lives\n` +
        `     there, not on the table;\n` +
        `  4. redeploy (boot re-applies the policies), or run \`cora db push\`.\n` +
        `${RLS_DOCS}`
    );
}

// The pre-Corabase names, kept so code written against them still compiles.
/** @deprecated Renamed to `isCorabaseManagedPolicy` in 0.39. */
export { isCorabaseManagedPolicy as isRebaseManagedPolicy };
