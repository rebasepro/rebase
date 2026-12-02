import {
    adminRequestRoleFor,
    CORABASE_ADMIN_REQUEST_ROLE,
    CORABASE_ADMIN_ROLE,
    CORABASE_TABLE_SCHEMA,
    LEGACY_CORABASE_ADMIN_REQUEST_ROLE,
    LEGACY_CORABASE_ADMIN_ROLE,
    LEGACY_CORABASE_SCHEMA,
    LEGACY_CORABASE_USER_ROLE
} from "@corabase/types";
import { CORABASE_USER_ROLE } from "@corabase/common";
import { logger } from "@corabase/server";
import {
    AppRoleSetupError,
    ensureAppRole,
    readRecordedRequestRoles,
    recordRequestRoles,
    roleHoldsTableGrants,
    type RawSqlRunner
} from "./rls-enforcement";
import { planRequestRoleMigration } from "./request-role-migration";
import type { RlsSettings } from "./rls-settings";

/**
 * The request and admin roles' move from `rebase_*` to `cora_*` (0.40).
 *
 * Roles belong to the cluster, not the database, and a cluster is shared: a
 * project's previews and its other databases sit on the same server, and some
 * of them may still run the previous release, which switches to `rebase_user`
 * and writes its policies `TO rebase_admin`. So nothing here drops, renames or
 * alters an old role. Instead:
 *
 * - A database whose requests ran as the old default, `rebase_user`, and whose
 *   configuration names no request role, moves to `cora_user`: every grant the
 *   old role holds HERE is re-issued to the new one, and a policy whose `TO`
 *   list names the old role gets the new one beside it
 *   ({@link moveLegacyDefaultRequestRole}). The old role keeps its grants, so a
 *   process of the previous release still serving goes on working; the move is
 *   recorded under {@link LEGACY_REQUEST_ROLES_KEY}.
 * - Bridges, so that same process's ADMIN requests still pass the policies the
 *   new boot writes `TO cora_admin` / `TO cora_admin_request`: the old roles
 *   are made members of the new ones, inheriting, never able to switch into
 *   them ({@link bridgeLegacyAdminRoles}). PostgreSQL 16 or later, where a
 *   grant carries its own INHERIT option.
 *
 * A later release takes the bridges and the old role's grants back once no
 * deployment of 0.39 or earlier remains.
 */

/** The `corabase.schema_meta` key recording the request roles a database moved off. */
export const LEGACY_REQUEST_ROLES_KEY = "legacy_request_roles";

export { LEGACY_ADMIN_REQUEST_HOLDERS } from "./rls-enforcement";

const sqlLiteral = (value: string): string => `'${value.replace(/'/g, "''")}'`;

/** Whether these settings run requests as the default role, `cora_user`. */
export function usesDefaultRequestRole(rls: Pick<RlsSettings, "roles">): boolean {
    return rls.roles.length === 1 && rls.roles[0] === CORABASE_USER_ROLE;
}

/**
 * Whether this database's requests ran as the old default: `rebase_user` is
 * what it recorded, or it recorded nothing and `rebase_user` holds grants here.
 */
export async function ranAsLegacyDefault(run: RawSqlRunner, schemas: readonly string[]): Promise<boolean> {
    const recorded = await readRecordedRequestRoles(run);
    if (recorded) return recorded.length === 1 && recorded[0] === LEGACY_CORABASE_USER_ROLE;
    return roleHoldsTableGrants(run, [...schemas, "rebase"], LEGACY_CORABASE_USER_ROLE);
}

/** The first `server_version_num` whose role grants carry their own SET and INHERIT options. */
const PER_GRANT_OPTIONS_SINCE = 160000;

/**
 * The superuser SQL that gives a cluster the 0.40 roles, with the memberships
 * the runtime itself would grant, and the bridges from the old ones. For an
 * owner without CREATEROLE — what Corabase Cloud's control plane runs.
 *
 * Written for the server it is to run on (`server_version_num`): from
 * PostgreSQL 16 each membership carries its own SET and INHERIT options.
 * Before 16 those are a syntax error, so the grants are plain, the admin
 * request role inherits by its own `INHERIT` attribute (it belongs to exactly
 * the roles granted here), and there are no bridges — a bridge needs a grant
 * that inherits without the right to switch. Without a version, the 16 form.
 */
export function coraRolesSetupSql(connectionRole: string | undefined, serverVersionNum: number = PER_GRANT_OPTIONS_SINCE): string {
    const conn = connectionRole ? `"${connectionRole.replace(/"/g, "\"\"")}"` : "<your connection role>";
    const create = (role: string) =>
        `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN ` +
        `CREATE ROLE ${role} NOLOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT; END IF; END $$;`;
    const perGrant = serverVersionNum >= PER_GRANT_OPTIONS_SINCE;
    /** `role` granted to `member`, to switch into (`set`) or to inherit. */
    const grant = (role: string, member: string, use: "set" | "inherit") =>
        `GRANT ${role} TO ${member}${!perGrant ? "" : use === "set" ? " WITH SET TRUE, INHERIT FALSE" : " WITH INHERIT TRUE, SET FALSE"};`;
    const adminRequest = adminRequestRoleFor(CORABASE_USER_ROLE);
    const memberships = [
        create(CORABASE_USER_ROLE),
        grant(CORABASE_USER_ROLE, conn, "set"),
        create(CORABASE_ADMIN_ROLE),
        grant(CORABASE_ADMIN_ROLE, conn, "inherit"),
        create(adminRequest),
        create(CORABASE_ADMIN_REQUEST_ROLE),
        grant(adminRequest, conn, "set"),
        ...(perGrant ? [] : [`ALTER ROLE ${adminRequest} INHERIT;`]),
        grant(CORABASE_USER_ROLE, adminRequest, "inherit"),
        grant(CORABASE_ADMIN_ROLE, adminRequest, "inherit"),
        grant(CORABASE_ADMIN_REQUEST_ROLE, adminRequest, "inherit")
    ];
    if (!perGrant) return memberships.join("\n");
    return [
        ...memberships,
        "-- Bridges, so processes of 0.39 and earlier still pass the new admin policies:",
        `DO $$ BEGIN IF to_regrole('${LEGACY_CORABASE_ADMIN_ROLE}') IS NOT NULL THEN ` +
        `GRANT ${CORABASE_ADMIN_ROLE} TO ${LEGACY_CORABASE_ADMIN_ROLE} WITH INHERIT TRUE, SET FALSE; END IF; END $$;`,
        `DO $$ BEGIN IF to_regrole('${LEGACY_CORABASE_ADMIN_REQUEST_ROLE}') IS NOT NULL THEN ` +
        `GRANT ${CORABASE_ADMIN_REQUEST_ROLE} TO ${LEGACY_CORABASE_ADMIN_REQUEST_ROLE} WITH INHERIT TRUE, SET FALSE; END IF; END $$;`
    ].join("\n");
}

/**
 * The request roles the pre-0.40 schema recorded (`rebase.schema_meta`,
 * `request_roles`), read before the move — `undefined` when it recorded none,
 * or this connection may not read it. Looked up through the catalogue, so a
 * schema this connection may not use answers `undefined` instead of an error.
 */
async function readLegacySchemaRequestRoles(run: RawSqlRunner): Promise<string[] | undefined> {
    const [readable] = await run(`
        SELECT has_schema_privilege(n.oid, 'USAGE') AND has_table_privilege(c.oid, 'SELECT') AS ok
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = ${sqlLiteral(LEGACY_CORABASE_SCHEMA)} AND c.relname = 'schema_meta' AND c.relkind IN ('r', 'p')
    `);
    if (readable?.ok !== true) return undefined;
    const [row] = await run(`SELECT value FROM "${LEGACY_CORABASE_SCHEMA}"."schema_meta" WHERE key = 'request_roles'`);
    const value = row?.value === undefined || row.value === null ? "" : String(row.value).trim();
    return value === "" ? undefined : value.split(",").map((r) => r.trim()).filter(Boolean);
}

/**
 * Refuse, before the schema is renamed, a database that would move but could
 * not then run its requests: THIS connection's requests run as `rebase_user`
 * (the role it records, or one this connection may switch into), the settings
 * keep the default, `cora_user` does not exist, and this connection cannot
 * create it. Renaming first would leave a database the previous release
 * refuses (the auth stamp) and this one cannot serve.
 *
 * A `rebase_user` that merely exists on the server says nothing about this
 * database: another project on the cluster may have made it. A connection
 * that never switched into it gets no advice about it — and the move goes
 * ahead, after which the boot provisions `cora_user` as on any database.
 */
export async function assertCoraRequestRoleReachable(
    run: RawSqlRunner,
    rls: Pick<RlsSettings, "roles" | "provisionRole">
): Promise<void> {
    if (!usesDefaultRequestRole(rls)) return;
    const [state] = await run(`
        SELECT current_user AS connection,
               current_setting('server_version_num')::int AS version,
               to_regrole(${sqlLiteral(CORABASE_USER_ROLE)}) IS NOT NULL AS present,
               to_regrole(${sqlLiteral(LEGACY_CORABASE_USER_ROLE)}) IS NOT NULL AS legacy,
               CASE WHEN to_regrole(${sqlLiteral(LEGACY_CORABASE_USER_ROLE)}) IS NOT NULL
                    THEN pg_has_role(current_user, ${sqlLiteral(LEGACY_CORABASE_USER_ROLE)}, 'MEMBER') END AS member,
               (SELECT rolsuper OR rolcreaterole FROM pg_roles WHERE rolname = current_user) AS can_create
    `);
    if (state?.present === true || state?.legacy !== true) return;
    if (state.can_create === true && rls.provisionRole !== "never") return;
    if (state.member !== true) {
        const recorded = await readLegacySchemaRequestRoles(run);
        if (!recorded?.includes(LEGACY_CORABASE_USER_ROLE)) return;
    }
    throw new AppRoleSetupError(
        `This database's requests run as "${LEGACY_CORABASE_USER_ROLE}", which 0.40 renames to "${CORABASE_USER_ROLE}" — ` +
        `and "${CORABASE_USER_ROLE}" does not exist, and the connection role "${String(state.connection)}" cannot create it. ` +
        "Nothing was changed: the schema is still the old one, and the previous release still boots.",
        "Run as a database administrator, then restart (Corabase Cloud runs this for you):\n\n" +
        coraRolesSetupSql(String(state.connection), Number(state.version)) +
        `\n\nOr keep the old role for now: CORABASE_RLS_REQUEST_ROLE=${LEGACY_CORABASE_USER_ROLE}.`
    );
}

/**
 * Move the default request role from `rebase_user` to `cora_user` in this
 * database — when the settings keep the default and the database ran as the
 * old one. Copies every grant the old role holds here (tables, columns,
 * sequences, schemas, functions, default privileges, memberships), adds the
 * new role beside the old in every policy `TO` list naming it, and records
 * both. Revokes nothing. Idempotent: the record is written last.
 *
 * @returns whether it moved anything.
 */
export async function moveLegacyDefaultRequestRole(
    run: RawSqlRunner,
    schemas: readonly string[],
    rls: Pick<RlsSettings, "roles" | "provisionRole">
): Promise<boolean> {
    if (!usesDefaultRequestRole(rls)) return false;
    if (!(await ranAsLegacyDefault(run, schemas))) return false;
    const [legacy] = await run(`SELECT to_regrole(${sqlLiteral(LEGACY_CORABASE_USER_ROLE)}) IS NOT NULL AS present`);
    if (legacy?.present !== true) return false;

    const plan = await planRequestRoleMigration(run, [LEGACY_CORABASE_USER_ROLE], [CORABASE_USER_ROLE], { keepOldInPolicies: true });
    await ensureAppRole(run, [...schemas], { role: CORABASE_USER_ROLE, grants: "none", provisionRole: rls.provisionRole });
    for (const statement of plan.statements) await run(statement);
    await recordRequestRoles(run, [CORABASE_USER_ROLE]);
    await recordLegacyRequestRoles(run, [LEGACY_CORABASE_USER_ROLE]);
    logger.info(
        `🔐 [rls] Requests now run as "${CORABASE_USER_ROLE}" (0.40): ${plan.statements.length} grant(s) and policy change(s) ` +
        `copied from "${LEGACY_CORABASE_USER_ROLE}", which keeps its own so processes of the previous release go on working.`
    );
    if (plan.skipped.length > 0) {
        logger.warn(
            `⚠️ RLS enforcement: ${plan.skipped.length} grant(s) or policy role(s) "${LEGACY_CORABASE_USER_ROLE}" holds here ` +
            `were not carried over to "${CORABASE_USER_ROLE}": another role owns the object, and this connection may not change it. ` +
            `Requests reaching ${plan.skipped.length === 1 ? "it" : "them"} as "${CORABASE_USER_ROLE}" are refused until the owner runs:\n` +
            plan.skipped.map((s) => `  ${s.object} (owner "${s.owner}"): ${s.statement};`).join("\n")
        );
    }
    return true;
}

/** Record the request roles this database moved off, beside `request_roles`. */
export async function recordLegacyRequestRoles(run: RawSqlRunner, roles: readonly string[]): Promise<void> {
    await run(`
        INSERT INTO "${CORABASE_TABLE_SCHEMA}"."schema_meta" (key, value)
        VALUES (${sqlLiteral(LEGACY_REQUEST_ROLES_KEY)}, ${sqlLiteral(roles.join(","))})
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
        WHERE "schema_meta".value IS DISTINCT FROM EXCLUDED.value
    `);
}

/**
 * Make the old admin roles inherit the new ones, so an admin request of the
 * previous release — `rebase_user_admin`, a member of `rebase_admin` and
 * `rebase_admin_request` — passes policies written `TO cora_admin` and their
 * `TO cora_admin_request` companions. `INHERIT TRUE, SET FALSE`: nothing can
 * switch into the new roles through the old ones. PostgreSQL 16 or later;
 * a grant this connection may not make is reported, not fatal — those
 * processes' admin requests then see fewer rows until they are replaced.
 */
export async function bridgeLegacyAdminRoles(run: RawSqlRunner): Promise<void> {
    const [state] = await run("SELECT current_setting('server_version_num')::int >= 160000 AS per_grant");
    if (state?.per_grant !== true) return;
    for (const [legacy, current] of [
        [LEGACY_CORABASE_ADMIN_ROLE, CORABASE_ADMIN_ROLE],
        [LEGACY_CORABASE_ADMIN_REQUEST_ROLE, CORABASE_ADMIN_REQUEST_ROLE]
    ] as const) {
        const [roles] = await run(`
            SELECT to_regrole('${legacy}') IS NOT NULL AND to_regrole('${current}') IS NOT NULL AS both,
                   CASE WHEN to_regrole('${legacy}') IS NOT NULL AND to_regrole('${current}') IS NOT NULL
                        THEN pg_has_role('${legacy}', '${current}', 'USAGE') END AS bridged
        `);
        if (roles?.both !== true || roles.bridged === true) continue;
        try {
            await run(`GRANT ${current} TO ${legacy} WITH INHERIT TRUE, SET FALSE`);
        } catch (err) {
            logger.info(
                `🔐 [rls] "${legacy}" could not be made to inherit "${current}" (${err instanceof Error ? err.message : String(err)}). ` +
                "Admin requests from processes of the previous release see fewer rows until they are replaced. " +
                `A database administrator can run: GRANT ${current} TO ${legacy} WITH INHERIT TRUE, SET FALSE;`
            );
        }
    }
}
