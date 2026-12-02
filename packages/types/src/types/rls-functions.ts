/**
 * The SQL helper functions RLS policies call, and the schema they live in.
 *
 * ## One schema, and it is ours
 *
 * Corabase creates one schema in a project's database: `cora`. These
 * functions live in it alongside the framework's own tables, and that is the
 * whole contract — a reader can look at a database and know precisely which
 * namespace belongs to the framework and that nothing else was touched.
 *
 * The one addition is `rebase`, the schema's name until 0.40. A database
 * provisioned before then has its `rebase` schema renamed to `cora` in place
 * (the same objects, so stored policies follow by OID), and a thin
 * compatibility schema keeps the old name: a wrapper per function
 * (`rebase.uid()` calls `cora.uid()`) and a view per table, because SQL a user
 * wrote, string-bodied functions and processes of the previous release still
 * call the old names. See {@link LEGACY_CORABASE_SCHEMA}.
 *
 * It used to be two. `uid()`, `jwt()` and `roles()` sat in a schema called
 * `auth`, which is Supabase's name, chosen so that a developer who had written
 * Supabase RLS would recognise `auth.uid()`. The familiarity was real but the
 * name was not Corabase's to take, and taking it had a concrete cost: pointing
 * Corabase at a database that already had a Supabase `auth` schema meant
 * `CREATE OR REPLACE FUNCTION auth.uid() RETURNS text` against Supabase's
 * `RETURNS uuid`, which Postgres rejects outright —
 *
 *     ERROR:  cannot change return type of existing function
 *     HINT:   Use DROP FUNCTION auth.uid() first.
 *
 * — and the failure landed inside a catch-all that logged a warning and carried
 * on, leaving a database with auth tables, no helper functions, and policies
 * calling functions that did not exist. Under `cora db migrate` the same
 * statements aborted the migration instead.
 *
 * `cora.uid()` collides with nobody. A Supabase database keeps its `auth`
 * schema untouched and gains a `cora` one, which is what a gradual migration
 * needs.
 *
 * ## Why functions at all, rather than inlining `current_setting`
 *
 * Because the indirection has already been spent once. `uid()` resolves
 * `app.uid` and falls back to the pre-rename `app.user_id`, so that during a
 * rolling deploy — old and new pods serving one database — both eras resolve
 * the principal. That was a single `CREATE OR REPLACE`. Inlined into policy
 * bodies it would have been a rewrite of every policy on every table.
 *
 * ## Why the name is not configurable
 *
 * A policy body is stored SQL: Postgres parses `USING (…)` once and keeps it, so
 * these strings are written into every policy in every database Corabase has
 * provisioned. Everything that reads policies back — the SQL-to-policy parser
 * behind the admin UI, the drift checker, `rls-check` — would have to know the
 * configured value to recognise its own output. One frozen name is the feature.
 */

/** The schema Corabase owns. The only schema Corabase creates. */
export const CORABASE_SCHEMA = "cora";

/**
 * The principal of the current request, as text, or NULL in the server context.
 *
 * Never NULL for a user request — an anonymous one carries
 * {@link ANONYMOUS_USER_ID} — which is what makes `IS NULL` a reliable test for
 * the trusted server plane and `IS NOT NULL` a tautology.
 */
export const RLS_UID_SQL = `${CORABASE_SCHEMA}.uid()`;
/**
 * Is the caller one of this database's request roles? What a permissive
 * policy is ANDed with under `rls.policyTarget: "requestRole"`, so another
 * application's role holding a grant on the table gets nothing from it.
 * `current_user` is passed in — inside the function, which reads the recorded
 * roles with its owner's rights, `current_user` would be the owner — and the
 * sub-select makes it one evaluation per statement, not one per row.
 */
export const RLS_IS_REQUEST_ROLE_SQL = `(SELECT ${CORABASE_SCHEMA}.is_request_role(current_user::text))`;

/** The request's roles as a comma-separated string, for `string_to_array`. */
export const RLS_ROLES_SQL = `${CORABASE_SCHEMA}.roles()`;

/**
 * The Postgres role that policies granting only the server context or admins
 * are written `TO`: the injected `<table>_default_admin_*` baseline, and any
 * permissive rule whose every clause requires one of the two (`roles: ["admin"]`).
 *
 * Postgres ORs the permissive policies that apply to the current role. Written
 * `TO public`, the baseline applied to every signed-in user too, as
 * `(InitPlan) OR owner_id = (InitPlan)` — and an OR with a per-statement
 * constant arm cannot use the owner index, so a user's owner-scoped list or
 * count scanned the whole table (78 ms against 2.8 ms at 1M rows). Written `TO`
 * this role, the policy is not in a user's plan at all.
 *
 * It holds no privilege and cannot log in: being in it only decides which
 * policies apply, and those still test `cora.uid() IS NULL` or the `admin`
 * role. Admin requests switch to a request role that inherits it
 * ({@link adminRequestRoleFor}); a connection that is itself subject to RLS
 * inherits it for the server context. One fixed name, so the policy text is the
 * same in every deployment and every generated migration. FROZEN.
 */
export const CORABASE_ADMIN_ROLE = "cora_admin";

/**
 * The role the admin request roles ({@link adminRequestRoleFor}) inherit and
 * nothing else does, so an admin-only grant can apply to admin REQUESTS alone.
 *
 * {@link CORABASE_ADMIN_ROLE} cannot do that job: the connection inherits it for
 * the server context, and so would any process on it that does not switch
 * roles. Its policies therefore keep their test (`cora.uid() IS NULL` or the
 * `admin` role) — and any policy expression that is not a constant is a
 * security barrier, behind which Postgres will not evaluate a non-leakproof
 * operator as an index condition. An admin's `tags && $1`, `name ~ $1` or
 * jsonb filter scanned the whole table where the owner's used the index.
 *
 * Each admin-only grant gets a companion `TO` this role `USING (true)`.
 * Postgres folds the OR of the permissive policies to `true` for a member, the
 * barrier goes, and an admin request plans as the owner's does; restrictive
 * policies still apply. Membership is the boundary: only the admin request
 * roles hold it, granted `WITH INHERIT TRUE, SET FALSE`, and only from
 * PostgreSQL 16, whose per-grant INHERIT keeps the connection (which holds
 * those roles `WITH INHERIT FALSE`) out. A boot that finds the connection with
 * its privileges revokes every membership, and the companions admit nobody.
 * One fixed name, as {@link CORABASE_ADMIN_ROLE}. FROZEN.
 */
export const CORABASE_ADMIN_REQUEST_ROLE = "cora_admin_request";

/**
 * The role an admin request runs as, for a signed-in request role: it inherits
 * that role (its grants and every policy written for it) and
 * {@link CORABASE_ADMIN_ROLE}. One per request role rather than the shared
 * `cora_admin` itself, because roles belong to the cluster: a project with a
 * request role of its own (`rls.requestRole`) would otherwise share its admin
 * access with every other project on the cluster. FROZEN derivation.
 */
export function adminRequestRoleFor(requestRole: string): string {
    return `${requestRole}_admin`;
}

/**
 * Whether a request with these roles passes `rolesOverlap(["admin"])` — the
 * test `string_to_array(cora.roles(), ',') && ARRAY['admin']` makes of the
 * comma-joined `app.user_roles`, so a role name with a comma in it is split
 * exactly as Postgres splits it.
 */
export function holdsAdminRole(roles: readonly string[]): boolean {
    return roles.join(",").split(",").includes("admin");
}

/**
 * Whether the caller is a GUEST — signed in through anonymous sign-in rather
 * than with an account.
 *
 * A different question from {@link ANONYMOUS_USER_ID}, and the two are easy to
 * confuse: that sentinel means "no session at all", while this means "a session
 * with nobody behind it". Anonymous sign-in mints a real user row with a real
 * uid, so before this reached the database the two kinds of caller were one
 * principal inside every policy.
 */
export const RLS_IS_ANONYMOUS_SQL = `${CORABASE_SCHEMA}.is_anonymous()`;

/** The request's JWT claims as `jsonb`, or `{}`. */
export const RLS_JWT_SQL = `${CORABASE_SCHEMA}.jwt()`;

/**
 * The pre-1.0 spellings, for recognising policies and hand-written SQL that
 * predate the move.
 *
 * Kept because policies outlive the server that wrote them: a database migrated
 * by an older release still holds `auth.uid()` in its policy bodies until the
 * next push or boot recompiles them, and anything that reads policies back has
 * to recognise both eras or report the framework's own output as foreign drift.
 * Also used to give a project whose `securityRules` contain raw `auth.uid()` a
 * message naming the replacement, instead of a parse failure.
 */
export const LEGACY_RLS_SCHEMA = "auth";
export const LEGACY_RLS_UID_SQL = `${LEGACY_RLS_SCHEMA}.uid()`;
export const LEGACY_RLS_ROLES_SQL = `${LEGACY_RLS_SCHEMA}.roles()`;
export const LEGACY_RLS_JWT_SQL = `${LEGACY_RLS_SCHEMA}.jwt()`;

/**
 * Rewrites the pre-1.0 function calls (`auth.uid()`, …) in a fragment of
 * policy SQL, and the pre-0.40 ones (`rebase.uid()`, …) with them.
 *
 * Deliberately anchored on a word boundary and the schema qualifier, so a column
 * called `auth_uid` or a table named `auth` is left alone.
 */
export function rewriteLegacyRlsFunctions(sql: string): string {
    return rewriteLegacySchemaRlsFunctions(sql.replace(
        /\bauth\.(uid|jwt|roles)\s*\(\s*\)/gi,
        (_match, fn: string) => `${CORABASE_SCHEMA}.${fn.toLowerCase()}()`
    ));
}

/** Whether a fragment of SQL still calls the pre-1.0 functions. */
export function usesLegacyRlsFunctions(sql: string): boolean {
    return /\bauth\.(uid|jwt|roles)\s*\(\s*\)/i.test(sql);
}

/**
 * The names the database side had before 0.40, when the schema was `rebase`
 * and the roles `rebase_*`.
 *
 * Kept because both outlive the release that renamed them. A policy, a view or
 * a function a user wrote by hand still calls `rebase.uid()`; a database is
 * served by old and new processes at once during a rolling deploy; and roles
 * belong to the cluster, so a preview or another database on it may still run
 * the previous release. The boot renames the schema and builds the `rebase`
 * compatibility schema; the roles are left exactly as they are, bridged into
 * the new ones (see the server driver's `legacy-names` module).
 */
export const LEGACY_CORABASE_SCHEMA = "rebase";
/** The pre-0.40 request role. */
export const LEGACY_CORABASE_USER_ROLE = "rebase_user";
/** The pre-0.40 {@link CORABASE_ADMIN_ROLE}. */
export const LEGACY_CORABASE_ADMIN_ROLE = "rebase_admin";
/** The pre-0.40 {@link CORABASE_ADMIN_REQUEST_ROLE}. */
export const LEGACY_CORABASE_ADMIN_REQUEST_ROLE = "rebase_admin_request";

/**
 * Every reference to the pre-0.40 schema in a fragment of SQL — `rebase.<name>`
 * and `"rebase".<name>` — found outside string literals and comments.
 *
 * Since 0.40 the `rebase` schema is Corabase's: absent on a database created
 * by 0.40, or the compatibility schema on one that moved, whose functions wrap
 * and whose views mirror what is now in `cora`. So `rebase.<name>` in SQL a
 * project writes can only mean the object that lives in `cora` — its own
 * tables (`schema: "rebase"` reads as `cora`), its own functions, the helpers.
 *
 * Every name, not only the four helpers. A rule naming `rebase.team_members`
 * compiled to a policy that, on a fresh database, called a relation that does
 * not exist (the table was not served), and on a moved one bound to the
 * compatibility view, so neither `cora db schema-rename --revert` nor the
 * release that drops the compatibility schema could remove it.
 *
 * Dollar-quoted bodies are code, not literals: a function's body is where a
 * helper names `rebase.team_members`. Single-quoted literals are left alone
 * (`'api.rebase.pro'` is a host, not a schema), as is a name that only ends in
 * `rebase` (`myrebase.x`, `x.rebase.y`).
 */
function scanLegacySchemaReferences(sql: string, onReference: (start: number, quoted: boolean, name: string) => void): void {
    const n = sql.length;
    let i = 0;
    const isIdentChar = (c: string | undefined) => c !== undefined && /[A-Za-z0-9_$]/.test(c);
    const nameAt = (from: number): string => {
        if (sql[from] === "\"") {
            const end = sql.indexOf("\"", from + 1);
            return end < 0 ? sql.slice(from) : sql.slice(from, end + 1);
        }
        let end = from;
        while (end < n && isIdentChar(sql[end])) end++;
        return sql.slice(from, end);
    };
    while (i < n) {
        const c = sql[i];
        // Single-quoted literal, E'…' included ('' and \' both escape a quote).
        if (c === "'") {
            const backslashEscapes = i > 0 && (sql[i - 1] === "E" || sql[i - 1] === "e") && !isIdentChar(sql[i - 2]);
            i++;
            while (i < n) {
                if (backslashEscapes && sql[i] === "\\") { i += 2; continue; }
                if (sql[i] === "'") {
                    if (sql[i + 1] === "'") { i += 2; continue; }
                    break;
                }
                i++;
            }
            i++;
            continue;
        }
        if (c === "-" && sql[i + 1] === "-") {
            const end = sql.indexOf("\n", i);
            i = end < 0 ? n : end + 1;
            continue;
        }
        if (c === "/" && sql[i + 1] === "*") {
            const end = sql.indexOf("*/", i + 2);
            i = end < 0 ? n : end + 2;
            continue;
        }
        const prev = sql[i - 1];
        if (!isIdentChar(prev) && prev !== "." && prev !== "\"") {
            if (sql.startsWith(`"${LEGACY_CORABASE_SCHEMA}".`, i)) {
                const from = i + LEGACY_CORABASE_SCHEMA.length + 3;
                onReference(i, true, nameAt(from));
                i = from;
                continue;
            }
            if (sql.slice(i, i + LEGACY_CORABASE_SCHEMA.length + 1).toLowerCase() === `${LEGACY_CORABASE_SCHEMA}.`
                && (sql[i + LEGACY_CORABASE_SCHEMA.length + 1] === "\"" || isIdentChar(sql[i + LEGACY_CORABASE_SCHEMA.length + 1]))) {
                const from = i + LEGACY_CORABASE_SCHEMA.length + 1;
                onReference(i, false, nameAt(from));
                i = from;
                continue;
            }
        }
        // A double-quoted identifier is skipped whole, so `"my.rebase.x"` is one name.
        if (c === "\"") {
            const end = sql.indexOf("\"", i + 1);
            i = end < 0 ? n : end + 1;
            continue;
        }
        i++;
    }
}

/**
 * Rewrites every pre-0.40 schema reference (`rebase.<name>`, `"rebase".<name>`)
 * to `cora`. See {@link scanLegacySchemaReferences} for what counts.
 */
export function rewriteLegacySchemaReferences(sql: string): string {
    const edits: Array<{ start: number; quoted: boolean }> = [];
    scanLegacySchemaReferences(sql, (start, quoted) => { edits.push({ start, quoted }); });
    if (edits.length === 0) return sql;
    let out = "";
    let at = 0;
    for (const { start, quoted } of edits) {
        const length = LEGACY_CORABASE_SCHEMA.length + (quoted ? 2 : 0);
        out += sql.slice(at, start) + (quoted ? `"${CORABASE_SCHEMA}"` : CORABASE_SCHEMA);
        at = start + length;
    }
    return out + sql.slice(at);
}

/** The names a fragment of SQL still reaches through the pre-0.40 schema, `rebase.team_members` style, in order, once each. */
export function legacySchemaReferences(sql: string): string[] {
    const names: string[] = [];
    scanLegacySchemaReferences(sql, (_start, _quoted, name) => {
        const shown = `${LEGACY_CORABASE_SCHEMA}.${name}`;
        if (!names.includes(shown)) names.push(shown);
    });
    return names;
}

/** Statements {@link inCurrentSchema} has warned about, so each is said once per process. Bounded. */
const warnedStatements = new Set<string>();

/**
 * SQL an application runs — `corabase.sql(…)`, `getSql(c)(…)`, `openCorabase().sql(…)` —
 * with every pre-0.40 schema reference moved to `cora`, and one warning per
 * distinct statement through `warn`.
 *
 * Application code commonly says `SELECT … FROM rebase.users`. On a moved
 * database that reached the compatibility view; on a database 0.40 created (a
 * preview, a branch, a new project) it failed with 42P01. The rewrite is the
 * one rule SQL gets ({@link rewriteLegacySchemaReferences}), so the two cannot
 * disagree about what `rebase.<name>` means.
 */
export function inCurrentSchema(sql: string, warn?: (message: string) => void): string {
    if (!sql.toLowerCase().includes(LEGACY_CORABASE_SCHEMA)) return sql;
    const names = legacySchemaReferences(sql);
    if (names.length === 0) return sql;
    if (warn && !warnedStatements.has(sql) && warnedStatements.size < 500) {
        warnedStatements.add(sql);
        const shown = sql.replace(/\s+/g, " ").trim();
        warn(
            `A query names ${names.join(", ")}, the schema that is \`${CORABASE_SCHEMA}\` since 0.40. It ran with ` +
            `\`${CORABASE_SCHEMA}.\` in its place; change the code to say \`${CORABASE_SCHEMA}.\` ` +
            `(said once per statement): ${shown.length > 160 ? `${shown.slice(0, 160)}…` : shown}`
        );
    }
    return rewriteLegacySchemaReferences(sql);
}

/**
 * Rewrites the pre-0.40 schema in raw policy SQL: the helper calls
 * (`rebase.uid()`, …) and every other `rebase.<name>`. Applied by
 * {@link rewriteLegacyRlsFunctions}.
 */
export function rewriteLegacySchemaRlsFunctions(sql: string): string {
    return rewriteLegacySchemaReferences(sql);
}

/** Whether a fragment of SQL still names anything through the pre-0.40 `rebase` schema. */
export function usesLegacySchemaRlsFunctions(sql: string): boolean {
    return legacySchemaReferences(sql).length > 0;
}

/** @deprecated Renamed to `rewriteLegacySchemaRlsFunctions`. */
export function rewriteRebaseRlsFunctions(sql: string): string {
    return rewriteLegacySchemaRlsFunctions(sql);
}

/** @deprecated Renamed to `usesLegacySchemaRlsFunctions`. */
export function usesRebaseRlsFunctions(sql: string): boolean {
    return usesLegacySchemaRlsFunctions(sql);
}

// The pre-Corabase names of these constants. Their values follow the
// CORABASE_* names: `cora` since 0.40.
/** @deprecated Renamed to `CORABASE_SCHEMA` in 0.39. */
export { CORABASE_SCHEMA as REBASE_SCHEMA };
/** @deprecated Renamed to `CORABASE_ADMIN_ROLE` in 0.39. */
export { CORABASE_ADMIN_ROLE as REBASE_ADMIN_ROLE };
/** @deprecated Renamed to `CORABASE_ADMIN_REQUEST_ROLE` in 0.39. */
export { CORABASE_ADMIN_REQUEST_ROLE as REBASE_ADMIN_REQUEST_ROLE };
