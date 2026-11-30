/**
 * A table's row-level security as the rules the panel gates its controls by.
 *
 * The panel hides Create, Edit and Delete through `checkOperation`
 * (`@rebasepro/common`), which reads `securityRules` — and which treats a
 * collection with **no** rules as open to everyone. So the rules projected here
 * are the *effective* ones: what the author declared plus what Corabase injects
 * into Postgres beside them, computed by the same `getEffectiveSecurityRules`
 * the policy generator uses. The panel then hides exactly what the database
 * refuses, and a protected table never projects to an empty list.
 */
import type {
    CollectionTenantConfig,
    RedactedSecurityRule,
    SecurityRule,
    TableDescriptor
} from "@rebasepro/types";
import type {
    PostgresCollectionConfig,
    PostgresProperties
} from "@rebasepro/cms-types";
import { isRedactedSecurityRule, policy } from "@rebasepro/types";
import { getEffectiveSecurityRules } from "@rebasepro/cms-types";

/**
 * A rule as the evaluator should read it.
 *
 * The server sends a `RedactedSecurityRule` (`redacted: true`) in place of a
 * rule whose SQL it does not show this caller; the evaluator answers it
 * "unknown", as it answers any raw rule, so it is kept as it is. A rule whose
 * `using` / `withCheck` arrived as something other than SQL text is malformed
 * wire data, and is read as that same marker — its targeting kept, nothing
 * else that could change its meaning — rather than trusted to mean anything.
 */
function asEvaluated(rule: SecurityRule): SecurityRule {
    if (isRedactedSecurityRule(rule)) return rule;
    const malformed = (key: "using" | "withCheck"): boolean => {
        if (!Object.prototype.hasOwnProperty.call(rule, key)) return false;
        const value: unknown = Reflect.get(rule, key);
        return value !== undefined && typeof value !== "string";
    };
    if (!malformed("using") && !malformed("withCheck")) return rule;
    const marker: RedactedSecurityRule = {
        redacted: true,
        ...(rule.name !== undefined ? { name: rule.name } : {}),
        ...(rule.operation !== undefined ? { operation: rule.operation } : {}),
        ...(rule.operations !== undefined ? { operations: rule.operations } : {}),
        ...(rule.mode !== undefined ? { mode: rule.mode } : {}),
        ...(rule.roles !== undefined ? { roles: rule.roles } : {}),
        ...(rule.pgRoles !== undefined ? { pgRoles: rule.pgRoles } : {}),
        ...(rule.access !== undefined ? { access: rule.access } : {})
    };
    return marker;
}

/** The facts `getEffectiveSecurityRules` reads besides the rules themselves. */
export interface RlsProjectionBasis {
    /** The projected properties: the auth self-read rule names the id column. */
    properties: PostgresProperties;
}

/**
 * A view's rules. Its `rls` (`posture: "view"`) grants nothing by itself, so
 * it is not read:
 *
 * - a plain view runs `security_invoker`, so the tables it reads decide every
 *   row. That cannot be decided here, and is projected as a read rule the
 *   evaluator answers "unknown" for — the view is listed, the server decides;
 * - a materialized view is read by the roles it names (`["admin"]` when it
 *   names none), as `checkOperation` already enforces from `view.roles`.
 *
 * Writes are refused by `checkOperation` for every view.
 */
function viewRules(table: TableDescriptor): SecurityRule[] {
    if (table.view?.materialized) {
        return [{ name: `${table.table}_view_read`, operations: ["select"], roles: table.view.roles ?? ["admin"] }];
    }
    return [{
        name: `${table.table}_view_read`,
        operations: ["select"],
        condition: policy.raw("/* security_invoker: decided by the tables the view reads */")
    }];
}

/**
 * The rules the panel evaluates for a table.
 *
 * - a view (`kind: "view"`, `posture: "view"`) → its own read rule, from
 *   `view` (see `viewRules`).
 * - `posture: "view"` on a table, which the compiler never emits → one rule
 *   that grants nothing.
 * - `posture: "external"` / `posture: "unmanaged"` → one `"all"` rule carrying
 *   a raw SQL condition so the evaluator answers `"unknown"`: panel gating
 *   offers the controls and lets Postgres (`"external"`) or server hooks/scopes
 *   (`"unmanaged"`) decide each request, while client-side enforcement callers
 *   never misread the table as unconditionally open.
 * - `posture: "admin-only"` → the injected admin baseline alone: admins may
 *   read and write, nobody else may do anything.
 * - `posture: "rules"` → the declared rules, plus the admin baseline unless
 *   `defaultPolicies` is `false`.
 * - On top of either, as in Postgres: the auth table's self-read and its
 *   restrictive admin write gate, and the tenant table's restrictive tenancy
 *   rule.
 * - Rules the server withheld (`redacted: true`) evaluate as "unknown", like
 *   any raw rule.
 * - Should all of that come to nothing (a posture the compiler refuses, such as
 *   `admin-only` without the baseline), the result is one rule that grants
 *   nothing — never an empty list, which the panel reads as open.
 */
export function securityRulesFromRls(table: TableDescriptor, basis: RlsProjectionBasis): SecurityRule[] {
    if (table.kind === "view") return viewRules(table);
    if (table.rls.posture === "view") return [closedRule(table)];
    if (table.rls.posture === "external" || table.rls.posture === "unmanaged") {
        const note = table.rls.posture === "external"
            ? "/* external: decided by database RLS policies */"
            : "/* unmanaged: decided by application hooks and scopes */";
        return [{ name: `${table.table}_${table.rls.posture}`, operations: ["all"], condition: policy.raw(note) }];
    }

    const declared = table.rls.posture === "admin-only" ? [] : table.rls.rules.map(asEvaluated);
    const tenant: CollectionTenantConfig | undefined = table.tenant
        ? {
            field: table.tenant.field,
            from: table.tenant.from,
            ...(table.tenant.bypassRoles ? { bypassRoles: table.tenant.bypassRoles } : {})
        }
        : undefined;

    const collection: PostgresCollectionConfig = {
        slug: table.slug,
        name: table.name,
        table: table.table,
        schema: table.schema,
        properties: basis.properties,
        securityRules: declared,
        disableDefaultPolicies: !table.rls.defaultPolicies,
        ...(table.auth ? { auth: { enabled: true } } : {}),
        ...(tenant ? { tenant } : {})
    };

    const effective = getEffectiveSecurityRules(collection);
    if (effective.length > 0) return effective;
    return [closedRule(table)];
}

/** One rule that grants nothing: never an empty list, which the panel reads as open. */
function closedRule(table: TableDescriptor): SecurityRule {
    return { name: `${table.table}_closed`, operations: ["all"], condition: policy.false() };
}
