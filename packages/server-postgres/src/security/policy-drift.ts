/**
 * Compare the RLS policies a database actually has against the ones the
 * tables describe.
 *
 * Policies live in Postgres; the table definitions are only their *source*.
 * Nothing reconciled the two, which is how the demo database served empty
 * tables indefinitely: its policies granted `TO authenticated` (a Supabase
 * role name) while requests run as `rebase_user`, so RLS filtered every row.
 * The config was later corrected and the database never noticed — an empty
 * table is indistinguishable from a table with no data.
 *
 * Expected policies are parsed from `generatePostgresPoliciesDdl`, the same
 * function `db push` uses to write `.rebase/sql/policies.sql`, so this compares
 * against exactly what would be applied rather than a reimplementation.
 */
import { RLS_UID_SQL, type CompiledTable } from "@corabase/types";
import { ADMIN_REQUEST_POLICY_SUFFIX, toPostgresIdentifier } from "@corabase/utils";

import { generatePostgresPoliciesDdl, planTablePolicies } from "../schema/generate-postgres-ddl-logic";
import { planSchema } from "../schema/plan/plan-schema";

export interface PolicyRef {
    schema: string;
    table: string;
    name: string;
    /** Roles in the TO clause. */
    roles: string[];
    /** SELECT / INSERT / UPDATE / DELETE / ALL. */
    command: string;
    /** Whether a USING clause is present at all (not what it says). */
    hasUsing: boolean;
    /** Whether a WITH CHECK clause is present at all (not what it says). */
    hasWithCheck: boolean;
    /**
     * PERMISSIVE or RESTRICTIVE — the `AS` clause.
     *
     * An exact catalogue value on both sides, so it belongs with roles and
     * command rather than with the expression text. It matters more than either:
     * permissive policies are ORed together and restrictive ones ANDed, so a rule
     * declared `mode: "restrictive"` whose live policy is PERMISSIVE has had its
     * gate turned from a requirement into an alternative — the maximally
     * permissive way for this to be wrong.
     *
     * The DDL regex captured this from the start and the destructuring threw it
     * away; `pg_policies.permissive` was never selected.
     */
    mode?: "PERMISSIVE" | "RESTRICTIVE";
    /**
     * The live clause text, when read from `pg_policies`. Present only for live
     * policies (the expected side is parsed from DDL and does not carry it).
     * Used solely for the insecure-tautology scan, not for divergence — Postgres
     * rewrites this text, so it is not safe to diff against expected.
     */
    qual?: string | null;
    withCheck?: string | null;
}

export interface PolicyDrift {
    /** Described by the tables, absent from the database. */
    missing: PolicyRef[];
    /** In the database, described by no table — stale pushes live here. */
    orphaned: PolicyRef[];
    /** Same policy name, different roles or command. */
    diverged: { expected: PolicyRef; actual: PolicyRef; differences: string[] }[];
    /**
     * A live policy whose expression is the known-permissive tautology
     * `rebase.uid() IS NOT NULL` — true for anonymous visitors too, because the
     * user path coerces a blank id to the `'anonymous'` sentinel. This is what
     * `policy.authenticated()` used to compile to, so a database pushed before
     * that fix carries it, and neither the name, roles, command nor clause
     * *presence* differs from the corrected policy — the only thing that changed
     * is the expression text, which this checker otherwise (correctly) ignores.
     * So it is the one drift that hides from every other check here.
     *
     * @see reason  a sentence naming the clause and what to do.
     */
    insecure: { policy: PolicyRef; reason: string }[];
    /**
     * A table the tables describe whose RLS switch is off.
     *
     * `ALTER TABLE posts DISABLE ROW LEVEL SECURITY` leaves every row in
     * `pg_policies` untouched, so before this category every expected policy
     * still matched on name, roles, command and clause presence and the checker
     * reported clean — on a table Postgres was applying no filter to at all.
     * Requests run as `rebase_user`, which holds full DML, so the table is wide
     * open while `doctor` certifies it.
     *
     * `forced` reports `relforcerowsecurity`, which is what also subjects the
     * table's *owner* to its policies. Its absence is not drift on its own —
     * Corabase does not connect as the owner in the request path — so it is
     * reported for context rather than raised as a failure.
     */
    rlsDisabled: { schema: string; table: string; forced: boolean }[];
}

export interface Queryable {
    query<R>(text: string, values?: unknown[]): Promise<{ rows: R[] }>;
}

// The trailing group captures whichever clause follows the TO list, which is
// what tells us the clause is present.
const CREATE_POLICY = /CREATE POLICY "([^"]+)" ON "([^"]+)"\."([^"]+)"\s+AS (\w+)\s+FOR (\w+)\s+TO ([^\n]+?)(\s+USING\s*\(|\s+WITH CHECK\s*\(|;)/gi;

const WITH_CHECK_NEXT = /^\s+WITH CHECK\s*\(/i;

/**
 * Index just past the `)` closing a clause whose `(` ends at `open`.
 *
 * Needed because a policy expression nests parens and can contain a quoted
 * literal holding either character, so "find the next `)`" would stop early and
 * miss the `WITH CHECK` that follows.
 */
function clauseEnd(ddl: string, open: number): number {
    let depth = 1;
    let inQuote = false;
    for (let i = open; i < ddl.length; i++) {
        const c = ddl[i];
        if (inQuote) {
            // '' is an escaped quote inside a string, not a close.
            if (c === "'") {
                if (ddl[i + 1] === "'") i++;
                else inQuote = false;
            }
            continue;
        }
        if (c === "'") inQuote = true;
        else if (c === "(") depth++;
        else if (c === ")" && --depth === 0) return i + 1;
    }
    return ddl.length;
}

/**
 * `AS PERMISSIVE` / `AS RESTRICTIVE` from either side, or undefined.
 *
 * The DDL spells it as a bare word; `pg_policies.permissive` is the string
 * `"PERMISSIVE"`/`"RESTRICTIVE"` on modern Postgres but a boolean on some
 * drivers and older servers, so both are accepted. Anything unrecognised
 * becomes `undefined` and the comparison below skips it rather than inventing
 * drift from a shape we did not anticipate.
 */
function normalizeMode(raw: unknown): "PERMISSIVE" | "RESTRICTIVE" | undefined {
    if (typeof raw === "boolean") return raw ? "PERMISSIVE" : "RESTRICTIVE";
    if (typeof raw !== "string") return undefined;
    const upper = raw.trim().toUpperCase();
    if (upper === "PERMISSIVE" || upper === "TRUE" || upper === "T") return "PERMISSIVE";
    if (upper === "RESTRICTIVE" || upper === "FALSE" || upper === "F") return "RESTRICTIVE";
    return undefined;
}

/**
 * Parse the generated DDL rather than rebuilding the shape by hand.
 *
 * Each name is the one Postgres stores — its first 63 bytes — because that is
 * the name every live policy is compared under. A rule's name can be longer,
 * and read as written its policy was both "missing" and, once cut to a name of
 * the generated shape, an "orphan" the push's reconcile dropped right after
 * `policies.sql` created it.
 */
export function parseExpectedPolicies(ddl: string): PolicyRef[] {
    const found: PolicyRef[] = [];
    for (const m of ddl.matchAll(CREATE_POLICY)) {
        const [, name, schema, table, modeRaw, command, rolesRaw, clause] = m;
        const roles = rolesRaw
            .split(",")
            .map((r) => r.trim().replace(/^"|"$/g, ""))
            .filter(Boolean);

        // The generator emits USING before WITH CHECK, so what follows the TO
        // list settles USING; WITH CHECK is then whatever follows that clause.
        const hasUsing = /USING/i.test(clause);
        const hasWithCheck = hasUsing
            ? WITH_CHECK_NEXT.test(ddl.slice(clauseEnd(ddl, m.index + m[0].length)))
            : /WITH CHECK/i.test(clause);

        found.push({
            schema, table, name: toPostgresIdentifier(name), roles,
            command: command.toUpperCase(),
            hasUsing, hasWithCheck,
            mode: normalizeMode(modeRaw)
        });
    }
    return found;
}

async function readLivePolicies(client: Queryable, schemas: string[]): Promise<PolicyRef[]> {
    const { rows } = await client.query<{
        schemaname: string; tablename: string; policyname: string; roles: string[] | string; cmd: string;
        qual: string | null; with_check: string | null; permissive: string | boolean | null;
    }>(
        `SELECT schemaname, tablename, policyname, roles, cmd, qual, with_check, permissive
         FROM pg_policies
         WHERE schemaname = ANY($1)`,
        [schemas]
    );

    return rows.map((r) => ({
        schema: r.schemaname,
        table: r.tablename,
        name: r.policyname,
        // node-postgres yields text[] as an array; some drivers hand back "{a,b}".
        roles: Array.isArray(r.roles)
            ? r.roles
            : String(r.roles ?? "").replace(/^\{|\}$/g, "").split(",").filter(Boolean),
        command: (r.cmd ?? "ALL").toUpperCase(),
        // Presence only. Postgres rewrites the text, but it does not invent or
        // drop a clause: NULL here means the policy genuinely has none.
        hasUsing: r.qual != null,
        hasWithCheck: r.with_check != null,
        mode: normalizeMode(r.permissive),
        qual: r.qual,
        withCheck: r.with_check
    }));
}

/**
 * Tables the tables describe whose RLS switch is off.
 *
 * Read from `pg_class` because `pg_policies` cannot answer it: disabling RLS
 * leaves the policy rows in place, so every other comparison in this file keeps
 * matching while Postgres applies none of them.
 *
 * Only tables that expect at least one policy are considered. A table with no
 * declared rules is not asserting anything about RLS, and reporting it would
 * make the check noisy on exactly the projects least able to judge the noise.
 */
async function readTablesWithRlsOff(
    client: Queryable,
    tables: { schema: string; table: string }[]
): Promise<{ schema: string; table: string; forced: boolean }[]> {
    if (tables.length === 0) return [];
    const { rows } = await client.query<{
        schemaname: string; tablename: string; relrowsecurity: boolean; relforcerowsecurity: boolean;
    }>(
        `SELECT n.nspname AS schemaname,
                c.relname AS tablename,
                c.relrowsecurity,
                c.relforcerowsecurity
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE c.relkind = 'r'
            AND (n.nspname || '.' || c.relname) = ANY($1)`,
        [tables.map((t) => `${t.schema}.${t.table}`)]
    );

    return rows
        .filter((r) => !r.relrowsecurity)
        .map((r) => ({
            schema: r.schemaname,
            table: r.tablename,
            forced: !!r.relforcerowsecurity
        }));
}

/**
 * The permissive tautology `rebase.uid() IS NOT NULL`, without the
 * `<> 'anonymous'` guard that makes it mean "signed in".
 *
 * Whitespace varies with Postgres's rewrite, so match on a collapsed form. The
 * guard clause ({@link EXCLUDES_ANONYMOUS}, in any spelling) is what
 * distinguishes the corrected policy from the stale one, so its presence
 * clears the text.
 *
 * Both schema spellings are matched. The helpers moved from `auth` to `rebase`
 * in 1.0, and this check reads policies *as the database stored them*: a
 * database pushed before the move still holds `auth.uid()` until it is
 * recompiled, while everything written since — including raw `rls` rule
 * SQL, which the compiler rewrites on the way in — stores `rebase.uid()`.
 * Matching only the pre-1.0 name made the check blind to every policy a current
 * release could write, which is precisely the set still worth scanning.
 */
function isPermissiveAuthTautology(clause: string | null | undefined): boolean {
    if (!clause) return false;
    const flat = clause.toLowerCase().replace(/\s+/g, " ");
    // The call bare, or wrapped as an initPlan, which Postgres stores as
    // `( SELECT rebase.uid() AS uid)`.
    if (!/\b(?:rebase|auth)\.uid\s*\(\s*\)(?:\s+as\s+\w+\s*\))?\s*is not null/.test(flat)) return false;
    return !EXCLUDES_ANONYMOUS.some((guard) => guard.test(flat));
}

/**
 * The guard that makes the null test mean "signed in": the anonymous
 * sentinel excluded, in every spelling a policy reaches the catalogue in.
 *
 * `policy.authenticated()` compiles to `NOT IN ('anonymous', 'anon')`, which
 * Postgres stores as `<> ALL (ARRAY['anonymous'::text, 'anon'::text])`. Only
 * `<> 'anonymous'` was recognised, so `doctor` and every `db push` called each
 * `authenticated()` and `registered()` policy the insecure tautology. A list
 * that leaves out `'anonymous'` excludes nobody a signed-out request arrives
 * as, and does not clear it.
 */
const EXCLUDES_ANONYMOUS: RegExp[] = [
    /(?:<>|!=)\s*'anonymous'/,
    /(?:<>|!=)\s*all\s*\(\s*array\s*\[[^\]]*'anonymous'/,
    /\bnot in\s*\([^)]*'anonymous'/
];

const keyOf = (p: PolicyRef) => `${p.schema}.${p.table}.${p.name}`;

/**
 * Where the server-or-admin policies are expected: `TO rebase_admin` (`true`),
 * `TO public` (`false`), or `"detect"` — read off the database as a boot on
 * this connection would decide it (`adminPoliciesLiveForCli`). A boot whose
 * admin switch is not live writes them `TO public`, and that is not drift.
 */
export type AdminPoliciesExpectation = boolean | "detect";

/** {@link AdminPoliciesExpectation} as a yes or no. Left out, `TO rebase_admin`, as compiled. */
/** See `adminRequestCompanionsSafeForCli`. */
async function companionsSafe(client: Queryable): Promise<boolean> {
    const { adminRequestCompanionsSafeForCli } = await import("./rls-enforcement");
    return adminRequestCompanionsSafeForCli(async (text) => (await client.query<Record<string, unknown>>(text)).rows);
}

export async function resolveAdminPolicies(client: Queryable, expectation: AdminPoliciesExpectation | undefined): Promise<boolean> {
    if (expectation !== "detect") return expectation !== false;
    const { adminPoliciesLiveForCli } = await import("./rls-enforcement");
    return adminPoliciesLiveForCli(async (text) => (await client.query<Record<string, unknown>>(text)).rows);
}

/**
 * The policies the tables declare, parsed from the DDL `db push` writes —
 * with the ones the compiler put `TO rebase_admin` read as `TO public` where
 * `adminRoleAvailable` is false, as the boot and the push then write them. A
 * rule that names `rebase_admin` itself keeps it.
 */
export function expectedPolicies(compiledTables: readonly CompiledTable[], adminRoleAvailable: boolean): PolicyRef[] {
    const expected = parseExpectedPolicies(generatePostgresPoliciesDdl(compiledTables));
    if (adminRoleAvailable) return expected;
    const moved = new Set(planTablePolicies(compiledTables).flatMap(plan =>
        plan.policies.filter(policy => policy.adminTarget).map(policy => `${plan.schema}.${plan.table}.${policy.name}`)));
    return expected.map(p => moved.has(keyOf(p)) ? { ...p, roles: ["public"] } : p);
}
/**
 * The `TO rebase_admin_request USING (true)` companions a boot writes beside
 * the admin-only policies when it has made that role safe — never in
 * `policies.sql`, so not among the expected policies, and not orphans either
 * when they are there in that shape. Keyed `schema.table.name`.
 */
function adminRequestCompanions(compiledTables: readonly CompiledTable[]): Map<string, PolicyRef> {
    const ddl = planTablePolicies(compiledTables, { adminRequestRoleAvailable: true })
        .flatMap(plan => plan.policies.filter(policy => policy.adminRequestTarget).flatMap(policy => policy.statements))
        .join("\n");
    return new Map(parseExpectedPolicies(ddl).map(p => [keyOf(p), p]));
}

/**
 * The tables built-in auth serves whatever the project declares — its users,
 * when no project table is the auth table — whose policies every boot writes
 * from the framework's own definition (`BackendBootstrapper.defaultAuthTable`).
 * Not the project's to describe, so never reported as orphans of it.
 */
const BUILT_IN_AUTH_TABLES = new Set(["rebase.users"]);

const sameRoles = (a: string[], b: string[]) =>
    a.length === b.length && [...a].sort().join(",") === [...b].sort().join(",");

/**
 * Diff expected against live.
 *
 * Compares names, roles, command, and whether each clause exists — all exact
 * values. Policy expression *text* is deliberately not compared: Postgres
 * rewrites `qual`/`with_check` when storing them (parenthesising, casting,
 * schema-qualifying), so text comparison reports drift that does not exist, and
 * a check that cries wolf gets ignored.
 *
 * Presence is not text, though. A NULL `qual` is not a rewrite of an
 * expression, it is the absence of one, and absence has no false-positive risk:
 * either the generator emitted a clause or it did not. That distinction is worth
 * the extra comparison — a production database was found with a SELECT policy
 * whose `qual` was NULL, matching on every field this checked and denying 100%
 * of reads. The same blindness would hide a policy that fails open.
 */
export async function checkPolicyDrift(
    client: Queryable,
    compiledTables: readonly CompiledTable[],
    options: { adminRoleAvailable?: AdminPoliciesExpectation } = {}
): Promise<PolicyDrift> {
    const adminLive = await resolveAdminPolicies(client, options.adminRoleAvailable);
    const expected = expectedPolicies(compiledTables, adminLive);
    // A live companion is Corabase's only where a boot could have written it:
    // the admin switch live, and nothing but the admin request roles holding
    // its role. Otherwise it is an orphan — and push drops it.
    const companions = adminLive && await companionsSafe(client)
        ? adminRequestCompanions(compiledTables)
        : new Map<string, PolicyRef>();
    const schemaPlan = planSchema(compiledTables);
    const externalTables = schemaPlan.tables
        .filter((t) => t.rlsMode === "external")
        .map((t) => ({ schema: t.schema, table: t.table }));
    const nonManagedTables = new Set(
        schemaPlan.tables
            .filter((t) => t.rlsMode === "external" || t.rlsMode === "unmanaged")
            .map((t) => `${t.schema}.${t.table}`)
    );

    const schemas = [...new Set([...expected.map((p) => p.schema), ...externalTables.map((t) => t.schema)])];
    // Nothing expected means nothing to reconcile against; scanning every
    // schema would report the whole database as orphaned.
    if (schemas.length === 0) return { missing: [], orphaned: [], diverged: [], insecure: [], rlsDisabled: [] };

    const live = await readLivePolicies(client, schemas);
    const liveByKey = new Map(live.map((p) => [keyOf(p), p]));
    const expectedByKey = new Map(expected.map((p) => [keyOf(p), p]));

    const drift: PolicyDrift = { missing: [], orphaned: [], diverged: [], insecure: [], rlsDisabled: [] };

    // Before comparing policy against policy: is the switch even on? A table
    // with RLS disabled matches every expected policy on every field compared
    // below, so this has to be asked separately or it cannot be asked at all.
    // External tables are checked for `relrowsecurity` too (their policies live
    // outside Corabase, so RLS still has to be on); unmanaged tables are skipped.
    const expectedTables = [...new Map(
        expected.map((p) => [`${p.schema}.${p.table}`, { schema: p.schema, table: p.table }])
    ).values()];
    const rlsCheckedTables = [...new Map(
        [...expectedTables, ...externalTables].map((t) => [`${t.schema}.${t.table}`, t])
    ).values()];
    drift.rlsDisabled = await readTablesWithRlsOff(client, rlsCheckedTables);

    // Scan every live policy for the permissive tautology. This is deliberately
    // independent of the name-keyed diff below: a database pushed before the
    // `authenticated()` fix matches its expected policy on name, roles, command
    // and clause presence, so nothing else here would flag it.
    for (const p of live) {
        const clause = isPermissiveAuthTautology(p.qual)
            ? "USING"
            : isPermissiveAuthTautology(p.withCheck) ? "WITH CHECK" : null;
        if (clause) {
            drift.insecure.push({
                policy: p,
                reason: `${clause} is \`${RLS_UID_SQL} IS NOT NULL\`, which is true for anonymous ` +
                    `visitors too — this grants access to signed-out requests. It predates the ` +
                    `\`policy.authenticated()\` fix; re-run \`corabase db push\` to tighten it.`
            });
        }
    }

    for (const [key, want] of expectedByKey) {
        const got = liveByKey.get(key);
        if (!got) {
            drift.missing.push(want);
            continue;
        }
        const differences: string[] = [];
        if (!sameRoles(want.roles, got.roles)) {
            differences.push(`roles: expected [${want.roles.join(", ")}], database has [${got.roles.join(", ")}]`);
        }
        if (want.command !== got.command) {
            differences.push(`command: expected ${want.command}, database has ${got.command}`);
        }
        // Skipped when either side is unknown: an unrecognised catalogue shape
        // should not manufacture drift. See `normalizeMode`.
        if (want.mode && got.mode && want.mode !== got.mode) {
            differences.push(
                `mode: expected ${want.mode}, database has ${got.mode}` +
                (got.mode === "PERMISSIVE"
                    ? " — a RESTRICTIVE rule is ANDed with the others, a PERMISSIVE one is ORed, so this policy now widens access instead of narrowing it"
                    : " — a PERMISSIVE rule is ORed with the others, a RESTRICTIVE one is ANDed, so this policy now narrows access instead of widening it")
            );
        }
        for (const clause of ["USING", "WITH CHECK"] as const) {
            const key = clause === "USING" ? "hasUsing" : "hasWithCheck";
            if (want[key] === got[key]) continue;
            differences.push(want[key]
                ? `${clause}: expected an expression, database has none — this policy matches no rows`
                : `${clause}: expected none, database has an expression`);
        }
        if (differences.length > 0) drift.diverged.push({ expected: want, actual: got, differences });
    }

    const declaredTables = new Set(expectedTables.map(t => `${t.schema}.${t.table}`));
    for (const [key, got] of liveByKey) {
        if (expectedByKey.has(key)) continue;
        // Policies on `rls: "external"` / `rls: "unmanaged"` tables live outside
        // Corabase by declaration, so they are never orphaned drift.
        if (nonManagedTables.has(`${got.schema}.${got.table}`)) continue;
        // A table built-in auth serves and provisions itself, where no project
        // table is it: its policies are the boot's, not the project's strays.
        if (BUILT_IN_AUTH_TABLES.has(`${got.schema}.${got.table}`) && !declaredTables.has(`${got.schema}.${got.table}`)) continue;
        // A boot's admin-request companion, in exactly the shape it writes —
        // anything else under that name is reported like any other stranger.
        const companion = companions.get(key);
        if (companion && sameRoles(companion.roles, got.roles) && companion.command === got.command
            && got.mode === "PERMISSIVE" && companion.hasUsing === got.hasUsing && companion.hasWithCheck === got.hasWithCheck) continue;
        drift.orphaned.push(got);
    }

    return drift;
}

/**
 * Does this name look like one the generator produced for this table?
 *
 * Unnamed rules compile to `<table>_<op>_<sha1[0:7]>` (plus `_<idx>` when one
 * rule spans several operations), and the hash covers the rule's semantics — so
 * *editing* a rule renames its policy. The policy under the old name is left
 * behind by `db push`, which only DROPs the names it is about to CREATE, and
 * Postgres ORs PERMISSIVE policies together: a superseded `USING (true)` keeps
 * granting everything no matter how tight its replacement is.
 *
 * Matching the shape is what makes dropping them safe. A hand-written policy
 * would have to collide with a 7-hex digest to be mistaken for generated one;
 * a policy named anything else is left alone and merely reported, because a
 * custom name is indistinguishable from one someone wrote in SQL on purpose.
 */
export function isGeneratedPolicyName(name: string, table: string): boolean {
    return new RegExp(`^${table.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}_(select|insert|update|delete|all)_[0-9a-f]{7}(_\\d+)?$`)
        .test(name);
}

export interface OrphanCleanup {
    /** Superseded generated policies that were dropped. */
    dropped: PolicyRef[];
    /** Orphans left in place because their names are not generator-shaped. */
    kept: PolicyRef[];
}

/**
 * Drop the policies an earlier push superseded but never removed.
 *
 * Only touches tables the tables describe — a table with no expected
 * policy is not ours to reconcile, and scanning by schema alone would sweep up
 * policies belonging to something else sharing the database.
 */
export async function dropOrphanedPolicies(
    client: Queryable,
    drift: PolicyDrift,
    compiledTables: readonly CompiledTable[]
): Promise<OrphanCleanup> {
    const { dropped, kept } = partitionOrphans(drift, compiledTables);
    for (const p of dropped) {
        // Identifiers are quoted, and the name came from pg_policies rather than
        // from user input, so it is already a valid identifier.
        await client.query(`DROP POLICY IF EXISTS "${p.name}" ON "${p.schema}"."${p.table}"`);
    }
    return { dropped, kept };
}

/**
 * Which orphans {@link dropOrphanedPolicies} drops and which it keeps, decided
 * without dropping anything: what `db push --dry-run` lists.
 */
export function partitionOrphans(drift: PolicyDrift, compiledTables: readonly CompiledTable[]): OrphanCleanup {
    const expected = parseExpectedPolicies(generatePostgresPoliciesDdl(compiledTables));
    const managed = new Set(expected.map((p) => `${p.schema}.${p.table}`));

    const cleanup: OrphanCleanup = { dropped: [], kept: [] };
    for (const p of drift.orphaned) {
        // An admin-request companion reported as an orphan is one no current
        // rule earns (`checkPolicyDrift` leaves out the ones that do): its rule
        // was removed, renamed or narrowed, and it would go on admitting every
        // admin to every row. Dropped like a superseded generated policy.
        const droppable = isGeneratedPolicyName(p.name, p.table) || ADMIN_REQUEST_POLICY_SUFFIX.test(p.name);
        if (managed.has(`${p.schema}.${p.table}`) && droppable) cleanup.dropped.push(p);
        else cleanup.kept.push(p);
    }
    return cleanup;
}

/**
 * Drop the admin-request companions no current rule earns, and nothing else:
 * the `_ar_` policies on managed tables `checkPolicyDrift` reports as orphans.
 *
 * `db push` gets this from its orphan cleanup. A migration replays
 * `policies.sql`, which drops the companion of every policy it rewrites, but
 * runs no cleanup — so the companion of a rule removed or renamed since would
 * stay, admitting every admin to every row, on a deployment whose boot never
 * provisions. `corabase db migrate` runs this after it applies.
 */
export async function dropStaleAdminRequestCompanions(
    client: Queryable,
    compiledTables: readonly CompiledTable[],
    options: { adminRoleAvailable?: AdminPoliciesExpectation } = {}
): Promise<PolicyRef[]> {
    const drift = await checkPolicyDrift(client, compiledTables, options);
    const stale = partitionOrphans({ ...drift, orphaned: drift.orphaned.filter(p => ADMIN_REQUEST_POLICY_SUFFIX.test(p.name)) }, compiledTables).dropped;
    for (const p of stale) {
        await client.query(`DROP POLICY IF EXISTS "${p.name.replace(/"/g, '""')}" ON "${p.schema.replace(/"/g, '""')}"."${p.table.replace(/"/g, '""')}"`);
    }
    return stale;
}

export const hasDrift = (d: PolicyDrift): boolean =>
    d.missing.length > 0 || d.orphaned.length > 0 || d.diverged.length > 0 || d.insecure.length > 0
    || d.rlsDisabled.length > 0;

/** Human-readable report; empty string when the database matches the config. */
export function formatPolicyDrift(drift: PolicyDrift): string {
    if (!hasDrift(drift)) return "";
    const lines: string[] = [];

    // First, because it subsumes every other finding on the same table: if RLS
    // is off, the policies listed below are not being applied at all.
    if (drift.rlsDisabled.length > 0) {
        lines.push("  RLS DISABLED — the table has policies, and Postgres is applying none of them:");
        for (const t of drift.rlsDisabled) {
            lines.push(`    • ${t.schema}.${t.table}${t.forced ? "" : " (and FORCE is off)"}`);
        }
        lines.push("    Every row is readable and writable by any request that reaches the table.");
        lines.push(`    Fix: ALTER TABLE "<schema>"."<table>" ENABLE ROW LEVEL SECURITY; or re-run \`corabase db push\`.`);
    }
    if (drift.missing.length > 0) {
        lines.push("  Missing — described by your tables, absent from the database:");
        for (const p of drift.missing) lines.push(`    • ${p.schema}.${p.table} → "${p.name}" (${p.command} TO ${p.roles.join(", ")})`);
        lines.push("    Run `corabase db push` to apply them.");
    }
    if (drift.orphaned.length > 0) {
        // Two different things share this list, and they want opposite
        // advice. A name of the shape an unnamed rule compiles to is a rule
        // edited since: the next push drops it. Any other name was written by
        // hand or by another tool, and may be the table's whole access model —
        // "left behind by an earlier push" was false of it, and telling its
        // author to drop it would take that access away.
        const superseded = drift.orphaned.filter((p) => isGeneratedPolicyName(p.name, p.table));
        const unowned = drift.orphaned.filter((p) => !isGeneratedPolicyName(p.name, p.table));
        lines.push("  Orphaned — in the database, described by no table:");
        for (const p of drift.orphaned) lines.push(`    • ${p.schema}.${p.table} → "${p.name}" (${p.command} TO ${p.roles.join(", ")})`);
        if (superseded.length > 0) {
            lines.push(`    ${superseded.map((p) => `"${p.name}"`).join(", ")}: left behind by an earlier push, when its rule changed. The next \`corabase db push\` drops it.`);
        }
        if (unowned.length > 0) {
            lines.push(`    ${unowned.map((p) => `"${p.name}"`).join(", ")}: written by hand or by another tool, and still in force.`);
            lines.push("    To keep one, describe it in its table's `rls` in backend/schema (Studio's RLS view imports it);");
            lines.push("    if it is stale, drop it by hand.");
        }
    }
    if (drift.diverged.length > 0) {
        lines.push("  Diverged — same policy, different definition:");
        for (const d of drift.diverged) {
            lines.push(`    • ${d.expected.schema}.${d.expected.table} → "${d.expected.name}"`);
            for (const diff of d.differences) lines.push(`        ${diff}`);
        }
    }
    if (drift.insecure.length > 0) {
        lines.push("  Insecure — a live policy grants access it should not:");
        for (const i of drift.insecure) {
            lines.push(`    • ${i.policy.schema}.${i.policy.table} → "${i.policy.name}"`);
            lines.push(`        ${i.reason}`);
        }
    }
    return lines.join("\n");
}
