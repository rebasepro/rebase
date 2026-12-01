import { ensureAppRole, recordRequestRoles, type RawSqlRunner } from "./rls-enforcement";

/**
 * Move a database from one set of request roles to another — what
 * `cora db request-role migrate --to …` runs.
 *
 * A role belongs to the cluster, so renaming one (`ALTER ROLE … RENAME`) moves
 * every database's grants at once, including another project's that shares
 * it. This instead creates the new role(s) and re-issues, in THIS database
 * only, every grant the old ones hold here: tables and views, columns,
 * sequences, schemas, functions, the default privileges this connection set,
 * and the memberships that carry other roles' policies (`rls.inheritRoles`).
 * Policies that name an old role in their `TO` list are re-pointed. The old
 * roles are left as they are — another database may still use them — and the
 * statements to take their grants back here are returned for the operator.
 *
 * Only what this connection may change is planned: a grant on an object it
 * owns (or holds the privilege on `WITH GRANT OPTION`), a membership it may
 * grant, a policy on a table it owns. The rest — another application's table
 * the old role was given a share of — is returned as `skipped`, each with the
 * statement its owner can run.
 */
export interface RequestRoleMigrationPlan {
    /** What to run, in order, to give the new roles what the old ones hold here. */
    statements: string[];
    /** What would take the old roles' grants back in this database, for the operator to run once satisfied. */
    revokeOld: string[];
    /** What the old roles hold here that this connection may not re-issue, for the object's owner to run. */
    skipped: SkippedMigrationStatement[];
}

/** A grant or policy change the move could not make from this connection. */
export interface SkippedMigrationStatement {
    /** The object, as SQL names it: `"reporting"."daily"`, `SCHEMA "reporting"`, `ROLE "reader"`. */
    object: string;
    /** The role that can run {@link statement}: the object's owner, or the bootstrap superuser for a role membership. */
    owner: string;
    /** The statement to run, without its semicolon. */
    statement: string;
}

const quoteIdent = (name: string): string => `"${name.replace(/"/g, "\"\"")}"`;
const sqlLiteral = (value: string): string => `'${value.replace(/'/g, "''")}'`;
const textArray = (values: readonly string[]): string =>
    values.length === 0 ? "ARRAY[]::text[]" : `ARRAY[${values.map(sqlLiteral).join(", ")}]::text[]`;

/** Which new role(s) each old role's grants go to: one old to every new, or pairwise. */
function roleMapping(from: readonly string[], to: readonly string[]): Map<string, string[]> {
    if (from.length === 1) return new Map([[from[0], [...to]]]);
    if (from.length === to.length) return new Map(from.map((role, i) => [role, [to[i]]]));
    throw new Error(
        `Cannot map ${from.length} request roles (${from.join(", ")}) onto ${to.length} (${to.join(", ")}): ` +
        "move from one role to any number, or between two lists of the same length (pairwise, in order)."
    );
}

/**
 * Read the catalogue and plan the move. Writes nothing; {@link migrateRequestRoles}
 * runs the plan.
 */
export async function planRequestRoleMigration(
    run: RawSqlRunner,
    from: readonly string[],
    to: readonly string[],
    options: {
        /**
         * Keep an old role in the `TO` list of a policy that names it, beside
         * the new one, rather than replacing it — for a move that leaves the
         * old role serving (processes of the previous release, 0.40's
         * `rebase_user` → `cora_user`).
         */
        keepOldInPolicies?: boolean;
    } = {}
): Promise<RequestRoleMigrationPlan> {
    const mapping = roleMapping(from, to);
    const statements: string[] = [];
    const revokeOld: string[] = [];
    const skipped: SkippedMigrationStatement[] = [];
    /** Queue `grants` (and the matching revoke), or hand them to `owner` when this connection may not run them. */
    const plan = (row: Record<string, unknown>, object: string, grants: string[], revoke?: string): void => {
        if (row.allowed === true) {
            statements.push(...grants);
            if (revoke) revokeOld.push(revoke);
            return;
        }
        for (const statement of grants) skipped.push({ object, owner: String(row.owner), statement });
    };
    const grantee = `(SELECT oid FROM pg_roles WHERE rolname = r.name)`;
    const userSchemas = "n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_%'";
    const oldRoles = textArray(from);

    const relations = await run(`
        SELECT r.name AS role, n.nspname AS schema, c.relname AS name, c.relkind AS kind,
               a.privilege_type AS privilege, a.is_grantable AS grantable,
               pg_get_userbyid(c.relowner) AS owner,
               pg_has_role(current_user, c.relowner, 'USAGE') OR CASE WHEN c.relkind = 'S'
                   THEN has_sequence_privilege(current_user, c.oid, a.privilege_type || ' WITH GRANT OPTION')
                   ELSE has_table_privilege(current_user, c.oid, a.privilege_type || ' WITH GRANT OPTION') END AS allowed
        FROM unnest(${oldRoles}) AS r(name)
        JOIN pg_class c ON c.relacl IS NOT NULL
        JOIN pg_namespace n ON n.oid = c.relnamespace AND ${userSchemas}
        CROSS JOIN LATERAL aclexplode(c.relacl) a
        WHERE a.grantee = ${grantee} AND c.relkind IN ('r', 'v', 'm', 'f', 'p', 'S')
        ORDER BY 2, 3, 5
    `);
    for (const row of relations) {
        const name = `${quoteIdent(String(row.schema))}.${quoteIdent(String(row.name))}`;
        const target = `${row.kind === "S" ? "SEQUENCE" : "TABLE"} ${name}`;
        plan(
            row,
            name,
            (mapping.get(String(row.role)) ?? []).map((role) =>
                `GRANT ${row.privilege} ON ${target} TO ${quoteIdent(role)}${row.grantable === true ? " WITH GRANT OPTION" : ""}`),
            `REVOKE ${row.privilege} ON ${target} FROM ${quoteIdent(String(row.role))}`
        );
    }

    const columns = await run(`
        SELECT r.name AS role, n.nspname AS schema, c.relname AS name, att.attname AS col, a.privilege_type AS privilege,
               pg_get_userbyid(c.relowner) AS owner,
               pg_has_role(current_user, c.relowner, 'USAGE')
                   OR has_column_privilege(current_user, c.oid, att.attnum, a.privilege_type || ' WITH GRANT OPTION') AS allowed
        FROM unnest(${oldRoles}) AS r(name)
        JOIN pg_attribute att ON att.attacl IS NOT NULL AND NOT att.attisdropped
        JOIN pg_class c ON c.oid = att.attrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace AND ${userSchemas}
        CROSS JOIN LATERAL aclexplode(att.attacl) a
        WHERE a.grantee = ${grantee}
        ORDER BY 2, 3, 4
    `);
    for (const row of columns) {
        const target = `${quoteIdent(String(row.schema))}.${quoteIdent(String(row.name))}`;
        plan(
            row,
            target,
            (mapping.get(String(row.role)) ?? []).map((role) =>
                `GRANT ${row.privilege} (${quoteIdent(String(row.col))}) ON TABLE ${target} TO ${quoteIdent(role)}`),
            `REVOKE ${row.privilege} (${quoteIdent(String(row.col))}) ON TABLE ${target} FROM ${quoteIdent(String(row.role))}`
        );
    }

    const schemas = await run(`
        SELECT r.name AS role, n.nspname AS schema, a.privilege_type AS privilege,
               pg_get_userbyid(n.nspowner) AS owner,
               pg_has_role(current_user, n.nspowner, 'USAGE')
                   OR has_schema_privilege(current_user, n.oid, a.privilege_type || ' WITH GRANT OPTION') AS allowed
        FROM unnest(${oldRoles}) AS r(name)
        JOIN pg_namespace n ON n.nspacl IS NOT NULL AND ${userSchemas}
        CROSS JOIN LATERAL aclexplode(n.nspacl) a
        WHERE a.grantee = ${grantee}
        ORDER BY 2
    `);
    for (const row of schemas) {
        const schema = quoteIdent(String(row.schema));
        plan(
            row,
            `SCHEMA ${schema}`,
            (mapping.get(String(row.role)) ?? []).map((role) => `GRANT ${row.privilege} ON SCHEMA ${schema} TO ${quoteIdent(role)}`),
            `REVOKE ${row.privilege} ON SCHEMA ${schema} FROM ${quoteIdent(String(row.role))}`
        );
    }

    const functions = await run(`
        SELECT r.name AS role, p.oid::regprocedure::text AS signature,
               pg_get_userbyid(p.proowner) AS owner,
               pg_has_role(current_user, p.proowner, 'USAGE')
                   OR has_function_privilege(current_user, p.oid, 'EXECUTE WITH GRANT OPTION') AS allowed
        FROM unnest(${oldRoles}) AS r(name)
        JOIN pg_proc p ON p.proacl IS NOT NULL
        JOIN pg_namespace n ON n.oid = p.pronamespace AND ${userSchemas}
        CROSS JOIN LATERAL aclexplode(p.proacl) a
        WHERE a.grantee = ${grantee} AND a.privilege_type = 'EXECUTE'
        ORDER BY 2
    `);
    for (const row of functions) {
        plan(
            row,
            `FUNCTION ${String(row.signature)}`,
            (mapping.get(String(row.role)) ?? []).map((role) => `GRANT EXECUTE ON FUNCTION ${row.signature} TO ${quoteIdent(role)}`),
            `REVOKE EXECUTE ON FUNCTION ${row.signature} FROM ${quoteIdent(String(row.role))}`
        );
    }

    // Default privileges this connection set: what makes tables created later
    // reachable. Ones another role set are that role's to change.
    const defaults = await run(`
        SELECT r.name AS role, n.nspname AS schema, d.defaclobjtype AS kind, a.privilege_type AS privilege
        FROM unnest(${oldRoles}) AS r(name)
        JOIN pg_default_acl d ON d.defaclrole = (SELECT oid FROM pg_roles WHERE rolname = current_user)
        LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace
        CROSS JOIN LATERAL aclexplode(d.defaclacl) a
        WHERE a.grantee = ${grantee}
        ORDER BY 2, 3, 4
    `);
    const objectKinds: Record<string, string> = { r: "TABLES", S: "SEQUENCES", f: "FUNCTIONS", T: "TYPES", n: "SCHEMAS" };
    for (const row of defaults) {
        const kind = objectKinds[String(row.kind)];
        if (!kind) continue;
        const scope = row.schema ? ` IN SCHEMA ${quoteIdent(String(row.schema))}` : "";
        for (const role of mapping.get(String(row.role)) ?? []) {
            statements.push(`ALTER DEFAULT PRIVILEGES${scope} GRANT ${row.privilege} ON ${kind} TO ${quoteIdent(role)}`);
        }
        revokeOld.push(`ALTER DEFAULT PRIVILEGES${scope} REVOKE ${row.privilege} ON ${kind} FROM ${quoteIdent(String(row.role))}`);
    }

    // Memberships that carry another role's policies (rls.inheritRoles):
    // the inherit option goes with them, from PostgreSQL 16.
    // `inherit_option` is a column from 16 on, and naming it before then fails
    // the statement whatever a CASE around it says. Granting one takes its
    // ADMIN OPTION, or — before 16, and for a role that is not a superuser —
    // CREATEROLE; a superuser may grant any.
    const [server] = await run("SELECT current_setting('server_version_num')::int >= 160000 AS per_grant");
    const memberships = await run(`
        SELECT r.name AS role, g.rolname AS member_of,
               ${server?.per_grant === true ? "m.inherit_option" : "false"} AS inherits,
               pg_get_userbyid(10) AS owner,
               pg_has_role(current_user, g.oid, 'MEMBER WITH ADMIN OPTION')
                   ${server?.per_grant === true ? "" : "OR (NOT g.rolsuper AND (SELECT rolcreaterole FROM pg_roles WHERE rolname = current_user))"} AS allowed
        FROM unnest(${oldRoles}) AS r(name)
        JOIN pg_auth_members m ON m.member = ${grantee}
        JOIN pg_roles g ON g.oid = m.roleid
        ORDER BY 2
    `);
    for (const row of memberships) {
        const option = row.inherits === true ? " WITH INHERIT TRUE, SET FALSE" : "";
        plan(
            row,
            `ROLE ${quoteIdent(String(row.member_of))}`,
            (mapping.get(String(row.role)) ?? []).map((role) => `GRANT ${quoteIdent(String(row.member_of))} TO ${quoteIdent(role)}${option}`)
        );
    }

    // Policies that name an old role: re-pointed, keeping every other role.
    // `ALTER POLICY` is the table owner's alone.
    const policies = await run(`
        SELECT p.schemaname AS schema, p.tablename AS name, p.policyname AS policy, p.roles::text[] AS roles,
               pg_get_userbyid(c.relowner) AS owner, pg_has_role(current_user, c.relowner, 'USAGE') AS allowed
        FROM pg_policies p
        JOIN pg_namespace n ON n.nspname = p.schemaname
        JOIN pg_class c ON c.relnamespace = n.oid AND c.relname = p.tablename
        WHERE p.roles && ${oldRoles}::name[]
        ORDER BY 1, 2, 3
    `);
    for (const row of policies) {
        const current = Array.isArray(row.roles)
            ? row.roles.map(String)
            : String(row.roles ?? "").replace(/^\{|\}$/g, "").split(",").filter(Boolean);
        const next = Array.from(new Set(current.flatMap((r) =>
            options.keepOldInPolicies && mapping.has(r) ? [r, ...(mapping.get(r) ?? [])] : mapping.get(r) ?? [r])));
        const table = `${quoteIdent(String(row.schema))}.${quoteIdent(String(row.name))}`;
        plan(row, table, [
            `ALTER POLICY ${quoteIdent(String(row.policy))} ON ${table} ` +
            `TO ${next.map((r) => (r === "public" ? "public" : quoteIdent(r))).join(", ")}`
        ]);
    }

    return { statements, revokeOld, skipped };
}

/**
 * Provision the new role(s), run the plan, and record the new roles — in one
 * transaction where the runner has one, so a failure leaves the database on
 * its old roles. Returns the plan that ran.
 */
export async function migrateRequestRoles(
    run: RawSqlRunner,
    options: { from: readonly string[]; to: readonly string[]; schemas: readonly string[] }
): Promise<RequestRoleMigrationPlan> {
    const plan = await planRequestRoleMigration(run, options.from, options.to);
    // The role and the right to switch into it; the grants come from the plan.
    for (const role of options.to) await ensureAppRole(run, [...options.schemas], { role, grants: "none" });
    for (const statement of plan.statements) await run(statement);
    await recordRequestRoles(run, options.to);
    return plan;
}
