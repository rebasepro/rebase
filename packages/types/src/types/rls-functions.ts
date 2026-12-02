/**
 * The SQL helper functions RLS policies call, and the schemas Corabase owns.
 *
 * ## Two schemas, both ours
 *
 * Corabase creates two schemas in a project's database:
 *
 * - `corabase` ({@link CORABASE_TABLE_SCHEMA}) holds the framework's tables —
 *   users, sessions, `schema_meta`, jobs, history — and every table an
 *   application declares in the framework's schema.
 * - `cora` ({@link CORABASE_FUNCTION_SCHEMA}) holds the SQL helper API:
 *   `cora.uid()`, `cora.roles()`, the RLS helpers, the realtime capture
 *   functions. Policies and application SQL call these by name.
 *
 * A reader can look at a database and know precisely which namespaces belong
 * to the framework and that nothing else was touched.
 *
 * Two names because the helpers are short and typed by hand in every policy
 * (`cora.uid()`), while the tables are the framework's data and read as its
 * name. Until the release after 0.41 the tables lived in `cora` beside the
 * helpers; a database provisioned then has them moved to `corabase` in place
 * (`ALTER … SET SCHEMA`, the same objects, so policies, triggers and foreign
 * keys follow by OID), and a view per table keeps `cora.<table>` working for
 * SQL that still names it.
 *
 * Before 0.40 the schema was `rebase`. A database provisioned then has its
 * `rebase` schema renamed in place, and a thin compatibility schema keeps the
 * old name: a wrapper per function (`rebase.uid()` calls `cora.uid()`) and a
 * view per table (`rebase.users` shows `corabase.users`). See
 * {@link LEGACY_CORABASE_SCHEMA}.
 *
 * The helpers once sat in a schema called `auth`: `uid()`, `jwt()` and
 * `roles()`, in Supabase's schema, chosen so that a developer who had written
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
 * ## Why the names are not configurable
 *
 * A policy body is stored SQL: Postgres parses `USING (…)` once and keeps it, so
 * these strings are written into every policy in every database Corabase has
 * provisioned. Everything that reads policies back — the SQL-to-policy parser
 * behind the admin UI, the drift checker, `rls-check` — would have to know the
 * configured value to recognise its own output. Frozen names are the feature.
 */

/**
 * The schema of the SQL helper API: `cora.uid()`, `cora.roles()`,
 * `cora.jwt()`, the RLS helpers and the realtime capture functions. Policies
 * and application SQL call them by this name. FROZEN.
 */
export const CORABASE_FUNCTION_SCHEMA = "cora";

/**
 * The schema of the framework's tables (`corabase.users`,
 * `corabase.schema_meta`, `corabase.jobs`, …), and of every table an
 * application declares in the framework's schema (`schema: "corabase"`;
 * `"cora"` and `"rebase"` read as this). FROZEN.
 */
export const CORABASE_TABLE_SCHEMA = "corabase";

/**
 * The schema the framework's tables lived in from 0.40 until
 * {@link CORABASE_TABLE_SCHEMA}: the same schema as
 * {@link CORABASE_FUNCTION_SCHEMA}, which keeps a view per moved table so
 * `cora.<table>` still reads and writes.
 */
export const PREVIOUS_CORABASE_TABLE_SCHEMA = CORABASE_FUNCTION_SCHEMA;

/** The schemas the framework's tables can be in for the driver a process runs. */
export type FrameworkTableSchema = typeof CORABASE_TABLE_SCHEMA | typeof PREVIOUS_CORABASE_TABLE_SCHEMA;

/**
 * Where {@link setFrameworkTableSchema} keeps its answer: on `globalThis`, not
 * in this module, because this package is inlined into other packages' bundles
 * and every copy must read what the runtime set.
 */
const TABLE_SCHEMA_KEY = Symbol.for("@corabase/types.frameworkTableSchema");

const isFrameworkTableSchema = (value: unknown): value is FrameworkTableSchema =>
    value === CORABASE_TABLE_SCHEMA || value === PREVIOUS_CORABASE_TABLE_SCHEMA;

/**
 * Where the framework's tables are for the database driver this process runs:
 * `corabase`, or `cora` under a `@corabase/server-postgres` of 0.41 or earlier.
 *
 * The one place that answers it at runtime. On the managed runtime a bundle
 * carries its own driver while this package, `@corabase/common` and
 * `@corabase/server` are the image's, so a project built with 0.41 keeps
 * running a driver that keeps its tables in `cora` and never moves them. The
 * runtime sets this when it loads the driver (`setFrameworkTableSchema`), and
 * everything in the image that names a framework table — the stores, a table
 * declared in the framework's schema, the SQL rewrite — reads it here, so the
 * tables are served where that driver keeps them. Once the project is rebuilt
 * with a newer driver, that driver's first boot moves them to `corabase`.
 * `corabase` until something says otherwise: a process that imports a current
 * driver directly needs nothing.
 */
export function frameworkTableSchema(): FrameworkTableSchema {
    const set: unknown = Reflect.get(globalThis, TABLE_SCHEMA_KEY);
    return isFrameworkTableSchema(set) ? set : CORABASE_TABLE_SCHEMA;
}

/**
 * Say where the framework's tables are for the driver just loaded. Called by
 * the runtime once per driver it loads, before it compiles the project's
 * tables. See {@link frameworkTableSchema}.
 */
export function setFrameworkTableSchema(schema: FrameworkTableSchema): void {
    Reflect.set(globalThis, TABLE_SCHEMA_KEY, schema);
}

/**
 * @deprecated Use `CORABASE_FUNCTION_SCHEMA` (`cora`, the SQL helper API) or
 * `CORABASE_TABLE_SCHEMA` (`corabase`, the framework's tables). Its value is
 * still `cora`.
 */
export const CORABASE_SCHEMA = CORABASE_FUNCTION_SCHEMA;

/**
 * The principal of the current request, as text, or NULL in the server context.
 *
 * Never NULL for a user request — an anonymous one carries
 * {@link ANONYMOUS_USER_ID} — which is what makes `IS NULL` a reliable test for
 * the trusted server plane and `IS NOT NULL` a tautology.
 */
export const RLS_UID_SQL = `${CORABASE_FUNCTION_SCHEMA}.uid()`;
/**
 * Is the caller one of this database's request roles? What a permissive
 * policy is ANDed with under `rls.policyTarget: "requestRole"`, so another
 * application's role holding a grant on the table gets nothing from it.
 * `current_user` is passed in — inside the function, which reads the recorded
 * roles with its owner's rights, `current_user` would be the owner — and the
 * sub-select makes it one evaluation per statement, not one per row.
 */
export const RLS_IS_REQUEST_ROLE_SQL = `(SELECT ${CORABASE_FUNCTION_SCHEMA}.is_request_role(current_user::text))`;

/** The request's roles as a comma-separated string, for `string_to_array`. */
export const RLS_ROLES_SQL = `${CORABASE_FUNCTION_SCHEMA}.roles()`;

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
export const RLS_IS_ANONYMOUS_SQL = `${CORABASE_FUNCTION_SCHEMA}.is_anonymous()`;

/** The request's JWT claims as `jsonb`, or `{}`. */
export const RLS_JWT_SQL = `${CORABASE_FUNCTION_SCHEMA}.jwt()`;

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
        (_match, fn: string) => `${CORABASE_FUNCTION_SCHEMA}.${fn.toLowerCase()}()`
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

/** One `<schema>.<name>` found by {@link scanSchemaReferences}. */
export interface SchemaReference {
    /** Where the schema qualifier starts. */
    start: number;
    /** The schema as the scan was asked for it (lower case). */
    schema: string;
    /** Whether the qualifier was written `"<schema>".`. */
    quoted: boolean;
    /** The name after the dot, as written (quoted names keep their quotes). */
    name: string;
    /**
     * Whether it reads as a function or procedure: followed by `(` where no
     * relation is expected (`cora.uid()`, `FROM cora.search(…)`, `CALL …`), or
     * named after `FUNCTION`, `PROCEDURE`, `ROUTINE` or `AGGREGATE`. Otherwise a
     * relation or a type (`FROM cora.users`, `INSERT INTO cora.users (…)`,
     * `::cora.status`).
     */
    call: boolean;
}

/** Words after which `<schema>.<name>(` is a relation and its column list, not a call. */
const RELATION_BEFORE_PAREN = new Set(["INTO", "TABLE", "REFERENCES", "ON", "VIEW", "EXISTS", "COPY", "ONLY", "OF", "ANALYZE", "VACUUM"]);
/** Words after which `<schema>.<name>` names a routine whether or not an argument list follows. */
const ROUTINE_KEYWORDS = new Set(["FUNCTION", "PROCEDURE", "ROUTINE", "AGGREGATE"]);

/**
 * Every `<schema>.<name>` and `"<schema>".<name>` for the given schemas in a
 * fragment of SQL, found outside string literals and comments.
 *
 * Dollar-quoted bodies are code, not literals: a function's body is where a
 * helper names `rebase.team_members`. Single-quoted literals are left alone
 * (`'api.rebase.pro'` is a host, not a schema), as is a name that only ends in
 * the schema's name (`myrebase.x`, `x.rebase.y`), or only starts with it
 * (`corabase.users` is not a reference to `cora`).
 */
export function scanSchemaReferences(sql: string, schemas: readonly string[], onReference: (reference: SchemaReference) => void): void {
    const n = sql.length;
    let i = 0;
    const isIdentChar = (c: string | undefined) => c !== undefined && /[A-Za-z0-9_$]/.test(c);
    // A name stops at `$`: `pg_get_functiondef` closes a body with
    // `$function$` right after its last word, so `cora.users$function$` is
    // `cora.users` and the tag.
    const nameAt = (from: number): string => {
        if (sql[from] === "\"") {
            const end = sql.indexOf("\"", from + 1);
            return end < 0 ? sql.slice(from) : sql.slice(from, end + 1);
        }
        let end = from;
        while (end < n && isIdentChar(sql[end]) && sql[end] !== "$") end++;
        return sql.slice(from, end);
    };
    const wordBefore = (at: number): string => {
        let end = at;
        while (end > 0 && /\s/.test(sql[end - 1])) end--;
        let begin = end;
        while (begin > 0 && isIdentChar(sql[begin - 1])) begin--;
        return sql.slice(begin, end).toUpperCase();
    };
    // `ON` names a relation before a column list only in `CREATE INDEX … ON
    // t (…)`; in a join condition (`ON cora.uid() = …`) it is followed by a call.
    const inCreateIndex = (at: number): boolean => {
        const statementStart = sql.lastIndexOf(";", at) + 1;
        return /\bCREATE\s+(?:UNIQUE\s+)?INDEX\b/i.test(sql.slice(statementStart, at));
    };
    const isCall = (start: number, nameEnd: number): boolean => {
        const before = wordBefore(start);
        if (ROUTINE_KEYWORDS.has(before)) return true;
        let after = nameEnd;
        while (after < n && /\s/.test(sql[after])) after++;
        if (sql[after] !== "(") return false;
        if (before === "ON") return !inCreateIndex(start);
        return !RELATION_BEFORE_PAREN.has(before);
    };
    const wanted = schemas.map((schema) => schema.toLowerCase());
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
            let matched = false;
            for (const schema of wanted) {
                let from = -1;
                let quoted = false;
                if (sql.startsWith(`"${schema}".`, i)) {
                    from = i + schema.length + 3;
                    quoted = true;
                } else if (sql.slice(i, i + schema.length + 1).toLowerCase() === `${schema}.`
                    && (sql[i + schema.length + 1] === "\"" || isIdentChar(sql[i + schema.length + 1]))) {
                    from = i + schema.length + 1;
                }
                if (from < 0) continue;
                const name = nameAt(from);
                onReference({ start: i, schema, quoted, name, call: isCall(i, from + name.length) });
                i = from;
                matched = true;
                break;
            }
            if (matched) continue;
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
 * `sql` with the schema qualifier of each reference `target` answers for
 * replaced by the schema it returns; a reference it answers `undefined` for is
 * left as written. Quoted qualifiers stay quoted.
 */
export function replaceSchemaReferences(
    sql: string,
    schemas: readonly string[],
    target: (reference: SchemaReference) => string | undefined
): string {
    const edits: Array<{ start: number; length: number; replacement: string }> = [];
    scanSchemaReferences(sql, schemas, (reference) => {
        const to = target(reference);
        if (to === undefined) return;
        edits.push({
            start: reference.start,
            length: reference.schema.length + (reference.quoted ? 2 : 0),
            replacement: reference.quoted ? `"${to}"` : to
        });
    });
    if (edits.length === 0) return sql;
    let out = "";
    let at = 0;
    for (const { start, length, replacement } of edits) {
        out += sql.slice(at, start) + replacement;
        at = start + length;
    }
    return out + sql.slice(at);
}

/** A name as {@link scanSchemaReferences} reports it, as the catalogue spells it: `"Users"` → `Users`, `users` → `users`. */
function catalogueName(name: string): string {
    return name.startsWith("\"") ? name.slice(1, name.endsWith("\"") ? -1 : undefined).replace(/""/g, "\"") : name.toLowerCase();
}

/**
 * `sql` with every `<from>.<name>` whose name is in `names` requalified to
 * `<to>.<name>`, unless it reads as a call. For text whose objects are known
 * by name: a function body the boot rewrites after moving the tables it names
 * from `cora` to `corabase`, and back.
 */
export function requalifySchemaReferences(sql: string, from: string, to: string, names: ReadonlySet<string>): string {
    return replaceSchemaReferences(sql, [from], (reference) =>
        (!reference.call && names.has(catalogueName(reference.name)) ? to : undefined));
}

/**
 * Where a name the framework's schemas used to hold lives now:
 *
 * - `rebase.<function>(…)` → `cora`, the SQL helper API;
 * - `rebase.<table>` → `corabase`, the framework's tables;
 * - `cora.<table>` → `corabase`; `cora.<function>(…)` stays.
 *
 * `corabase` is {@link frameworkTableSchema}: under a driver that keeps the
 * tables in `cora`, a table named through `rebase.` goes to `cora`, and one
 * named through `cora.` stays.
 */
function currentSchemaOf(reference: SchemaReference): string | undefined {
    const tables = frameworkTableSchema();
    if (reference.schema === LEGACY_CORABASE_SCHEMA) return reference.call ? CORABASE_FUNCTION_SCHEMA : tables;
    // Under a driver that keeps the tables in `cora`, a name there is current.
    if (tables === PREVIOUS_CORABASE_TABLE_SCHEMA) return undefined;
    return reference.call ? undefined : tables;
}

const OLD_SCHEMAS: readonly string[] = [LEGACY_CORABASE_SCHEMA, PREVIOUS_CORABASE_TABLE_SCHEMA];

/**
 * Rewrites every reference to a name the framework's schemas used to hold to
 * where it lives now: the pre-0.40 `rebase.<name>` (a function to `cora`,
 * anything else to `corabase`) and a table named through `cora.<table>` (to
 * `corabase`). `cora.uid()` and every other call stays as it is. See
 * {@link scanSchemaReferences} for what counts and how a call is told from a
 * relation.
 *
 * Every name, not only the helpers. A rule naming `rebase.team_members`
 * compiled to a policy that, on a fresh database, called a relation that does
 * not exist (the table was not served), and on a moved one bound to the
 * compatibility view, so neither `cora db schema-rename --revert` nor the
 * release that drops the compatibility views could remove it.
 */
export function rewriteLegacySchemaReferences(sql: string): string {
    return replaceSchemaReferences(sql, OLD_SCHEMAS, currentSchemaOf);
}

/**
 * The names a fragment of SQL still reaches through an old schema, in order,
 * once each: `rebase.team_members`, `rebase.uid`, `cora.users`. A call through
 * `cora` is current and not listed.
 */
export function legacySchemaReferences(sql: string): string[] {
    const names: string[] = [];
    scanSchemaReferences(sql, OLD_SCHEMAS, (reference) => {
        if (currentSchemaOf(reference) === undefined) return;
        const shown = `${reference.schema}.${reference.name}`;
        if (!names.includes(shown)) names.push(shown);
    });
    return names;
}

/** Statements {@link inCurrentSchema} has warned about, so each is said once per process. Bounded. */
const warnedStatements = new Set<string>();

/** Whether `sql` could name an old schema at all: the cheap test before a scan. */
const MAY_NAME_OLD_SCHEMA = /(?:^|[^A-Za-z0-9_$."])"?(?:rebase|cora)"?\./i;

/**
 * SQL an application runs — `corabase.sql(…)`, `getSql(c)(…)`, `openCorabase().sql(…)` —
 * with every reference to an old schema moved where it lives now
 * ({@link rewriteLegacySchemaReferences}), and one warning per distinct
 * statement through `warn`.
 *
 * Application code commonly says `SELECT … FROM cora.users` (0.40 and 0.41)
 * or `rebase.users` (before). On a database that moved, the compatibility
 * views answer either; on one this release created (a preview, a branch, a
 * new project) there are none, and the query would fail with 42P01. The
 * rewrite is the one rule SQL gets, so the two cannot disagree about what a
 * name means.
 */
export function inCurrentSchema(sql: string, warn?: (message: string) => void): string {
    if (!MAY_NAME_OLD_SCHEMA.test(sql)) return sql;
    const names = legacySchemaReferences(sql);
    if (names.length === 0) return sql;
    if (warn && !warnedStatements.has(sql) && warnedStatements.size < 500) {
        warnedStatements.add(sql);
        const shown = sql.replace(/\s+/g, " ").trim();
        warn(
            `A query names ${names.join(", ")}. The framework's tables are in \`${frameworkTableSchema()}\` and its SQL ` +
            `functions in \`${CORABASE_FUNCTION_SCHEMA}\`; it ran with each name where it lives now. Change the code to ` +
            `say \`${frameworkTableSchema()}.<table>\` and \`${CORABASE_FUNCTION_SCHEMA}.<function>()\` ` +
            `(said once per statement): ${shown.length > 160 ? `${shown.slice(0, 160)}…` : shown}`
        );
    }
    return rewriteLegacySchemaReferences(sql);
}

/**
 * Rewrites the old schemas in raw policy SQL: the helper calls
 * (`rebase.uid()`, …) and every table named through `rebase.` or `cora.`.
 * Applied by {@link rewriteLegacyRlsFunctions}.
 */
export function rewriteLegacySchemaRlsFunctions(sql: string): string {
    return rewriteLegacySchemaReferences(sql);
}

/** Whether a fragment of SQL still names anything through the pre-0.40 `rebase` schema, or a table through `cora`. */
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
/** @deprecated Use `CORABASE_FUNCTION_SCHEMA` (the helpers) or `CORABASE_TABLE_SCHEMA` (the tables). Its value is still `cora`. */
export { CORABASE_SCHEMA as REBASE_SCHEMA };
/** @deprecated Renamed to `CORABASE_ADMIN_ROLE` in 0.39. */
export { CORABASE_ADMIN_ROLE as REBASE_ADMIN_ROLE };
/** @deprecated Renamed to `CORABASE_ADMIN_REQUEST_ROLE` in 0.39. */
export { CORABASE_ADMIN_REQUEST_ROLE as REBASE_ADMIN_REQUEST_ROLE };
