/**
 * Row-level security rules for a collection.
 *
 * 325 lines of RLS policy contract that used to sit in the middle of
 * `collections.ts`, between the admin panel's table view-models and the auth
 * collection config. It has no relationship to the shape of a collection — it is
 * the most-read part of the BaaS surface, and it now reads on its own.
 *
 * A rule is compiled to Postgres `CREATE POLICY` DDL and, for the structured
 * flavour, independently evaluated in JavaScript, so the admin UI's idea of what
 * a user may do derives from the same expression the database enforces.
 *
 * Note that rule *names* are not what you write: an unnamed rule compiles to
 * `<table>_<op>_<sha1[0:7]>`, plus an injected `default_admin` baseline. Derive
 * them with `getPolicyNamesForRule`/`getEffectiveSecurityRules` rather than
 * matching on `rule.name`.
 */
import type { PolicyCondition } from "./policy";

/**
 * SQL operation that a policy applies to.
 * @group Models
 */
export type SecurityOperation = "select" | "insert" | "update" | "delete" | "all";

/**
 * Who a rule's `access` shortcut admits.
 *
 * - `"public"` — every caller who reaches the database, signed in or not.
 * - `"authenticated"` — a signed-in caller: the `rebase.uid()` is neither the
 *   server context's `NULL` nor an anonymous visitor's sentinel (see
 *   `policy.authenticated()`). On a project with anonymous sign-in this
 *   includes guests: a guest session has a real uid.
 * - `"registered"` — a signed-in caller who has an account: `"authenticated"`
 *   minus guest sessions (see `policy.registered()`). What most rules meaning
 *   "a signed-in person" want on a project with anonymous sign-in enabled.
 *
 * @group Models
 */
export type SecurityRuleAccess = "public" | "authenticated" | "registered";

/**
 * Flexible Row Level Security rule for a collection.
 *
 * Built on PostgreSQL Row Level Security. Rules can range from
 * simple convenience shortcuts to fully custom SQL expressions, giving you the
 * full power of PostgreSQL Row Level Security.
 *
 * The authenticated user's identity is available in raw SQL via:
 * - `rebase.uid()`   — the user's ID
 * - `rebase.roles()` — comma-separated app role IDs
 * - `rebase.jwt()`   — full JWT claims as JSONB
 *
 * These are set automatically per-transaction by the backend.
 *
 * **How rules combine:** PostgreSQL evaluates all matching policies for an
 * operation. Permissive rules are OR'd together (any one passing is enough).
 * Restrictive rules are AND'd (all must pass). This is standard PostgreSQL RLS behavior.
 *
 * **Mutual exclusivity:** `ownerField`, `access` and raw SQL
 * (`using`/`withCheck`) cannot be combined with each other, and a structured
 * `condition`/`check` combines only with `access`
 * ({@link ConditionalAccessSecurityRule}). The type system enforces this —
 * attempting to set conflicting fields will produce a compile-time error.
 *
 * **Which form to reach for:** prefer the structured {@link StructuredSecurityRule}
 * (`condition`/`check`) or the shortcuts (`ownerField`, `access`, `roles`). These
 * are engine-agnostic and evaluated identically by the database and the admin UI,
 * so the UI never shows an action the database will reject. Raw SQL
 * ({@link RawSQLSecurityRule}) keeps full PostgreSQL power but is Postgres-only
 * and server-authoritative (the UI cannot evaluate arbitrary SQL locally).
 *
 * @group Models
 */
export type SecurityRule =
    | OwnerSecurityRule
    | PublicSecurityRule
    | AuthenticatedSecurityRule
    | RegisteredSecurityRule
    | ConditionalAccessSecurityRule
    | CheckedAccessSecurityRule
    | StructuredSecurityRule
    | RawSQLSecurityRule
    | RawSQLCheckOnlySecurityRule
    | RolesOnlySecurityRule
    | RedactedSecurityRule;

/**
 * Shared fields for all SecurityRule variants.
 * @group Models
 */
export interface SecurityRuleBase {
    /**
     * Optional human-readable name for the policy.
     * If not provided, one will be auto-generated from the table name and operation.
     * Must be unique per table.
     *
     * When using `operations` (array), each generated policy will have the
     * operation name appended, e.g. `"owner_access_select"`, `"owner_access_update"`.
     */
    name?: string;

    /**
     * Which SQL operation this policy applies to.
     * Use this when the policy targets a single operation or all operations.
     *
     * For multiple specific operations, use `operations` (array) instead.
     * If neither is specified, defaults to `"all"`.
     *
     * @default "all"
     */
    operation?: SecurityOperation;

    /**
     * Array of SQL operations this policy applies to.
     * The compiler will generate one PostgreSQL policy per operation, sharing
     * the same configuration.
     *
     * This reduces boilerplate when the same rule applies to multiple (but not all)
     * operations.
     *
     * Takes precedence over `operation` (singular) if both are specified.
     *
     * @example
     * // Same rule for select and update
     * { operations: ["select", "update"], ownerField: "user_id" }
     *
     * @example
     * // Equivalent to operation: "all"
     * { operations: ["all"], ownerField: "user_id" }
     */
    operations?: readonly SecurityOperation[];

    /**
     * Whether this policy is `"permissive"` (default) or `"restrictive"`.
     *
     * - **permissive**: Multiple permissive policies for the same operation are
     *   OR'd together — if *any* passes, access is granted.
     * - **restrictive**: Restrictive policies are AND'd with all permissive
     *   policies — they act as additional gates that *must* also pass.
     *
     * This is the standard PostgreSQL RLS model.
     *
     * @default "permissive"
     */
    mode?: "permissive" | "restrictive";

    /**
     * **Shortcut.** Restrict this rule to users that have one of these
     * application-level roles.
     *
     * **Important:** These are NOT native PostgreSQL database roles — names
     * like `public`, `anon` or `authenticated` belong to {@link pgRoles} and
     * produce a condition no user can satisfy if used here. These are
     * application roles managed by Corabase, stored as an inline `roles TEXT[]`
     * column on the users table, and injected into each transaction as
     * `app.user_roles` — which `rebase.roles()` reads.
     *
     * There is no roles registry: a role exists once it is assigned to a user.
     *
     * Generates a safe array-overlap condition — the user passes if they hold
     * *any* of the listed roles:
     *   `string_to_array(rebase.roles(), ',') && ARRAY['<role1>', '<role2>']`
     *
     * (Note: this is a true set intersection, NOT a regex/substring match, so
     * a role named `admin` never matches `nonadmin` or `superadmin`.)
     *
     * Can be combined with `ownerField`, `access`, `condition`, or raw
     * `using`/`withCheck`. When combined, the role check is AND'd with the
     * other condition.
     *
     * @example
     * // Only admins can delete
     * { operation: "delete", roles: ["admin"] }
     *
     * @example
     * // Admins have unfiltered read access to all rows
     * { operation: "select", roles: ["admin"], using: "true" }
     */
    roles?: readonly string[];

    // ── Advanced: native PostgreSQL role targeting ───────────────────────

    /**
     * **Advanced.** Native PostgreSQL database roles the policy applies to.
     *
     * By default, all generated policies target the `public` role (i.e.
     * every database connection). This is correct for most setups where
     * a single database role is used for all connections.
     *
     * **Important:** These are NOT the same as the application-level
     * {@link roles} (admin, editor, viewer, etc.) — those are enforced in the
     * USING/WITH CHECK clauses via `rebase.roles()`. This field controls the
     * PostgreSQL `TO` clause in `CREATE POLICY ... TO role_name`.
     *
     * Use this if you have dedicated PostgreSQL roles (e.g. `app_read`,
     * `app_write`) and want policies to target specific ones.
     *
     * @default ["public"]
     *
     * @example
     * // Only apply this policy when connected as `app_role`
     * { operation: "select", access: "public", pgRoles: ["app_role"] }
     */
    pgRoles?: readonly string[];
}

/**
 * Security rule that grants access based on row ownership.
 * Generates a USING/WITH CHECK clause like: `<column> = rebase.uid()`
 *
 * Cannot be combined with `using`, `withCheck`, or `access`.
 *
 * @example
 * { operation: "all", ownerField: "user_id" }
 *
 * @group Models
 */
export interface OwnerSecurityRule extends SecurityRuleBase {
    /** The property (column) that stores the owner's user ID. */
    ownerField: string;
    access?: never;
    using?: never;
    withCheck?: never;
    condition?: never;
    check?: never;
}

/**
 * Security rule that grants unrestricted row access (no row filtering).
 * Generates `USING (true)`.
 *
 * This means "no row-level filter", NOT "anonymous/unauthenticated access" on
 * its own: when the API requires a token (`AUTH_REQUIRE`, the default) a
 * caller without one is refused before RLS is consulted. This only controls
 * which *rows* a caller who reached the database sees.
 *
 * Cannot be combined with `using`, `withCheck`, or `ownerField`. To narrow the
 * rows, add a `condition` — that is a {@link ConditionalAccessSecurityRule}.
 *
 * For "any signed-in caller", see {@link AuthenticatedSecurityRule}.
 *
 * @example
 * // Public read (every caller sees all rows)
 * { operation: "select", access: "public" }
 *
 * @group Models
 */
export interface PublicSecurityRule extends SecurityRuleBase {
    /** Grant unrestricted row access for this operation. */
    access: "public";
    ownerField?: never;
    using?: never;
    withCheck?: never;
    condition?: never;
    check?: never;
}

/**
 * Security rule that grants any signed-in caller row access, with no row
 * filter. Generates the signed-in test `policy.authenticated()` compiles to:
 * `rebase.uid()` is neither the server context's `NULL` nor an anonymous
 * visitor's sentinel.
 *
 * Older releases did not type this shape and compiled it to a policy that
 * denies every row; it is a new shape with its own policy name (see
 * `getPolicyNameHash`).
 *
 * Cannot be combined with `using`, `withCheck`, or `ownerField`. To narrow the
 * rows, add a `condition` — that is a {@link ConditionalAccessSecurityRule}.
 *
 * @example
 * // Any signed-in caller reads every row
 * { operation: "select", access: "authenticated" }
 *
 * @group Models
 */
export interface AuthenticatedSecurityRule extends SecurityRuleBase {
    /** Grant row access, with no row filter, to any signed-in caller. */
    access: "authenticated";
    ownerField?: never;
    using?: never;
    withCheck?: never;
    condition?: never;
    check?: never;
}

/**
 * Security rule that grants any signed-in caller who has an account row
 * access, with no row filter: {@link AuthenticatedSecurityRule} minus guest
 * sessions. Generates the test `policy.registered()` compiles to — signed in,
 * and `rebase.is_anonymous()` is false.
 *
 * On a project with anonymous sign-in, a guest (`POST /auth/anonymous`) has a
 * real uid and a real session, so `access: "authenticated"` admits anyone who
 * presses "Continue as guest". Reach for `"registered"` when the rule is about
 * a person who could be held responsible: writing a review, joining an
 * organization, spending money.
 *
 * A new shape with its own policy name (see `getPolicyNameHash`).
 *
 * Cannot be combined with `using`, `withCheck`, or `ownerField`. To narrow the
 * rows, add a `condition` — that is a {@link ConditionalAccessSecurityRule}.
 *
 * @example
 * // Only callers with an account may post a review
 * { operation: "insert", access: "registered" }
 *
 * @group Models
 */
export interface RegisteredSecurityRule extends SecurityRuleBase {
    /** Grant row access, with no row filter, to any signed-in caller who is not a guest. */
    access: "registered";
    ownerField?: never;
    using?: never;
    withCheck?: never;
    condition?: never;
    check?: never;
}

/**
 * Security rule that grants `access` on the rows matching a condition:
 * "anyone (or any signed-in caller) may do this, on rows where …".
 *
 * - `access: "public"` compiles to `USING (<condition>)` — no caller test.
 * - `access: "authenticated"` compiles to
 *   `USING (<signed in> AND <condition>)`.
 * - `access: "registered"` compiles to
 *   `USING (<signed in, not a guest> AND <condition>)`.
 *
 * The write clause is derived as a structured rule derives it: `WITH CHECK`
 * from `check`, falling back to `condition`, gated by `access` the same way.
 * With only `check` ({@link CheckedAccessSecurityRule}), the `USING` clause is
 * the `access` test alone.
 *
 * `condition` / `check` take a {@link PolicyExpression} or the
 * {@link PolicyShorthand} object form. `roles` ANDs an application-role test
 * on, as on every rule.
 *
 * A new shape: its policy names are hashed from their own input (see
 * `getPolicyNameHash`), so they never coincide with a name an older rule
 * shape compiles to.
 *
 * Cannot be combined with `ownerField` or raw `using`/`withCheck`.
 *
 * @example
 * // Anyone reads the published posts
 * { operation: "select", access: "public", condition: { status: "published" } }
 *
 * @example
 * // Signed-in callers may file a report, but only as an open one
 * { operation: "insert", access: "authenticated", check: { state: "open" } }
 *
 * @group Models
 */
export interface ConditionalAccessSecurityRule extends SecurityRuleBase {
    /** The callers the rule admits — see {@link SecurityRuleAccess}. */
    access: SecurityRuleAccess;

    /**
     * Which *existing* rows the callers may see / modify / delete (the `USING`
     * clause, ANDed with the `access` test).
     */
    condition: PolicyCondition;

    /**
     * Which *new/updated* row values the callers may write (the `WITH CHECK`
     * clause, ANDed with the `access` test). Defaults to `condition`.
     */
    check?: PolicyCondition;

    ownerField?: never;
    using?: never;
    withCheck?: never;
}

/**
 * {@link ConditionalAccessSecurityRule} with only a `check`: the callers named
 * by `access` may write rows matching `check`; the `USING` clause (for
 * `select` / `update` / `delete`) is the `access` test alone.
 *
 * @example
 * // Signed-in callers may insert reports, only as open ones
 * { operation: "insert", access: "authenticated", check: { state: "open" } }
 *
 * @group Models
 */
export interface CheckedAccessSecurityRule extends SecurityRuleBase {
    /** The callers the rule admits — see {@link SecurityRuleAccess}. */
    access: SecurityRuleAccess;

    /**
     * Which *new/updated* row values the callers may write (the `WITH CHECK`
     * clause, ANDed with the `access` test).
     */
    check: PolicyCondition;

    condition?: never;
    ownerField?: never;
    using?: never;
    withCheck?: never;
}

/**
 * Security rule expressed as a structured, engine-agnostic
 * {@link PolicyExpression}. This is the **recommended** way to write a
 * non-trivial condition: it compiles to PostgreSQL `USING`/`WITH CHECK` SQL
 * *and* is evaluated identically by the admin UI, so the UI can never show an
 * action the database will reject.
 *
 * Cannot be combined with `ownerField` or raw `using`/`withCheck`; combined
 * with `access` it is a {@link ConditionalAccessSecurityRule}.
 *
 * @example
 * // Rows of one organisation that are not deleted (shorthand form)
 * { operation: "select", condition: { orgId: "acme", deletedAt: null } }
 *
 * @example
 * // Owner, or any user holding the `moderator` role
 * {
 *   operation: "update",
 *   condition: policy.or(
 *       policy.compare(policy.field("user_id"), "eq", policy.authUid()),
 *       policy.rolesOverlap(["moderator"])
 *   )
 * }
 *
 * @group Models
 */
export interface StructuredSecurityRule extends SecurityRuleBase {
    /**
     * Structured condition for the `USING` clause — which *existing* rows are
     * visible / can be modified / deleted (SELECT, UPDATE, DELETE).
     *
     * A {@link PolicyExpression}, or the {@link PolicyShorthand} object form
     * (`{ status: "published" }` — each column equals its value).
     */
    condition: PolicyCondition;

    /**
     * Structured condition for the `WITH CHECK` clause — which *new/updated*
     * row values are allowed (INSERT, UPDATE). Defaults to `condition` when
     * omitted, mirroring PostgreSQL's own behavior. Takes the same two forms
     * as `condition`.
     */
    check?: PolicyCondition;

    ownerField?: never;
    access?: never;
    using?: never;
    withCheck?: never;
}

/**
 * Security rule using raw SQL expressions for full PostgreSQL RLS power.
 *
 * **Postgres-only and server-authoritative.** Arbitrary SQL cannot be
 * evaluated by the admin UI, so a rule using this form is treated as *unknown*
 * client-side (never silently allowed) and its effect on visible actions is
 * reflected from the server. For conditions that should also drive the UI
 * precisely, prefer the structured {@link StructuredSecurityRule}.
 *
 * Cannot be combined with `ownerField`, `access`, or structured `condition`.
 *
 * You can reference columns via `{column_name}` which will be resolved to
 * `table.column_name` in the generated Drizzle code.
 *
 * @example
 * // Rows published in the last 30 days are visible
 * { operation: "select", using: "{published_at} > now() - interval '30 days'" }
 *
 * @example
 * // Only the owner, or users with 'moderator' role
 * {
 *   operation: "select",
 *   using: "{user_id} = rebase.uid() OR rebase.roles() ~ 'moderator'"
 * }
 *
 * @group Models
 */
export interface RawSQLSecurityRule extends SecurityRuleBase {
    /**
     * Raw SQL expression for the `USING` clause.
     * This controls which *existing* rows are visible / can be modified / deleted.
     * Applied to SELECT, UPDATE, and DELETE.
     */
    using: string;

    /**
     * Raw SQL expression for the `WITH CHECK` clause.
     * This controls which *new/updated* row values are allowed.
     * Applied to INSERT and UPDATE.
     *
     * If not provided on INSERT/UPDATE policies, falls back to `using`
     * (which matches PostgreSQL's own default behavior).
     */
    withCheck?: string;

    ownerField?: never;
    access?: never;
    condition?: never;
    check?: never;
}

/**
 * Security rule with a raw SQL `WITH CHECK` clause and no `USING` clause — the
 * shape of every INSERT policy, which checks the row being written and has no
 * existing row to filter.
 *
 * On an operation that takes a `USING` clause, the missing one grants no rows,
 * as a Postgres policy without one does.
 *
 * @example
 * // Anyone may insert a row they own
 * { operation: "insert", withCheck: "{owner_id} = rebase.uid()" }
 *
 * @group Models
 */
export interface RawSQLCheckOnlySecurityRule extends SecurityRuleBase {
    /**
     * Raw SQL expression for the `WITH CHECK` clause.
     * This controls which *new/updated* row values are allowed.
     * Applied to INSERT and UPDATE.
     */
    withCheck: string;

    using?: never;
    ownerField?: never;
    access?: never;
    condition?: never;
    check?: never;
}

/**
 * Security rule that only filters by application roles, without any
 * row-level condition (USING/WITH CHECK).
 *
 * Useful for simple "only admins can access this table" rules where
 * no per-row filtering is needed.
 *
 * @example
 * // Only admins can delete
 * { operation: "delete", roles: ["admin"] }
 *
 * @group Models
 */
export interface RolesOnlySecurityRule extends SecurityRuleBase {
    ownerField?: never;
    access?: never;
    using?: never;
    withCheck?: never;
    condition?: never;
    check?: never;
}
/**
 * A rule whose SQL the server did not show this caller.
 *
 * `GET /api/schema/tables` serves a table's `rls.rules` to every caller who may
 * read the table's description, because the panel decides which controls to
 * offer from them. Raw SQL — a `using` / `withCheck` string, or a
 * `policy.raw(…)` node anywhere inside a `condition` / `check` — is served
 * only to administrators and `schema:read` holders: it is a description of
 * the authorization model, not of the data. Everyone else receives this
 * marker in the rule's place. It keeps what decides whom the rule concerns
 * (`operation` / `operations`, `mode`, `roles`, `access`) and says nothing
 * about which rows.
 *
 * Read-only: it is never authored. A table whose `rls` carries one is refused
 * when it is compiled, and no policy is ever generated from one.
 *
 * The client-side evaluator treats it exactly as it treats a raw rule it
 * cannot evaluate: *unknown*, never *allowed*. Panel gating (which resolves
 * unknown optimistically) offers the action and lets Postgres decide;
 * enforcement callers (which resolve unknown as deny) refuse.
 *
 * @example
 * // What a non-admin is served for `{ operation: "update", roles: ["editor"], using: "owner_id = rebase.uid()" }`
 * { operation: "update", roles: ["editor"], redacted: true }
 *
 * @group Models
 */
export interface RedactedSecurityRule extends SecurityRuleBase {
    /** The rule's clauses were withheld from this caller. */
    redacted: true;
    /** Who the rule admits, when the rule said so — see {@link SecurityRuleAccess}. */
    access?: SecurityRuleAccess;
    ownerField?: never;
    using?: never;
    withCheck?: never;
    condition?: never;
    check?: never;
}

/**
 * Whether a rule is the {@link RedactedSecurityRule} marker the server sends
 * in place of a rule whose SQL it withheld.
 *
 * @group Models
 */
export function isRedactedSecurityRule(rule: SecurityRule): rule is RedactedSecurityRule {
    return "redacted" in rule && rule.redacted === true;
}
