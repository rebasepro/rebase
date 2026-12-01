import {
    CORABASE_SCHEMA,
    LEGACY_CORABASE_SCHEMA
} from "@corabase/types";
import { logger } from "@corabase/server";
import type { RawSqlRunner } from "../security/rls-enforcement";

/**
 * The move from the pre-0.40 `rebase` schema to `cora`, in place.
 *
 * ## What a database of each age holds
 *
 * - **fresh** — neither schema. The boot creates `cora`, and then the
 *   compatibility schema (below).
 * - **legacy** — `rebase` is Corabase's own schema, `cora` does not exist.
 *   Provisioned by 0.39 or earlier. Renamed here.
 * - **current** — `cora` exists, and `rebase`, if present, is the
 *   compatibility schema: marked by its comment ({@link COMPAT_SCHEMA_COMMENT}).
 * - **conflict** — `cora` exists and so does a `rebase` that is not the
 *   compatibility schema. Something created it after the move (an old
 *   migration file, an older runtime on a fresh database). Never merged
 *   automatically: the boot refuses and names both.
 *
 * ## The rename
 *
 * `ALTER SCHEMA rebase RENAME TO cora` moves every table, index, sequence,
 * trigger and function at once and keeps their OIDs. Postgres stores a
 * policy, a view, a column default and a trigger by the OIDs of what they
 * reference, so every one of them follows: a policy compiled as
 * `rebase.uid() IS NULL` reads back as `cora.uid() IS NULL` with nothing
 * rewritten. What does NOT follow is SQL kept as text: a `LANGUAGE sql` or
 * plpgsql function body written as a string literal is parsed when it runs,
 * so `CREATE FUNCTION my_uid() … AS 'SELECT rebase.uid()'` would fail after
 * the rename. That, the SQL users keep in files and migrations, and processes
 * of the previous release still serving during a rolling deploy are what the
 * compatibility schema is for.
 *
 * ## The compatibility schema
 *
 * `rebase` again, holding the old names and nothing of its own:
 *
 * - a wrapper for every function in `cora` with plain `IN` arguments
 *   (`rebase.uid()` is `SELECT cora.uid()`, an inlinable SQL function, so a
 *   policy calling it plans exactly as one calling `cora.uid()`), and a copy
 *   of every other function — trigger functions above all, which cannot
 *   delegate. Kept in step on every boot ({@link syncCompatSchema}), with the
 *   EXECUTE grants of the function it mirrors;
 * - a view `rebase.schema_meta` over `cora.schema_meta`, always. It is how a
 *   runtime of 0.39 or earlier, booted against this database, reads the auth
 *   schema stamp — now 3 — and refuses before it creates anything. Without
 *   it such a runtime would find no stamp and provision a second, empty
 *   `rebase.users` beside the real one;
 * - at the rename only, a view over every other table that moved, so a
 *   process of the previous release still running keeps reading and writing
 *   `rebase.users` while the new one takes over. `security_invoker` from
 *   PostgreSQL 15, so the table's own policies and grants decide; before 15 a
 *   view would run with its owner's rights, so those views get no grant
 *   beyond their owner's.
 *
 * Removed by a later release, once no deployment of 0.39 or earlier remains.
 */

/** What the compatibility schema's comment starts with; how it is told apart from a schema of Corabase's own. */
export const COMPAT_SCHEMA_MARKER = "corabase:compat";

/** The comment on the compatibility schema. */
export const COMPAT_SCHEMA_COMMENT =
    `${COMPAT_SCHEMA_MARKER} — the names Corabase used before 0.40, kept working: wrappers over the ${CORABASE_SCHEMA} ` +
    "schema's functions and views over its tables. Safe to drop once nothing calls them. " +
    "See https://corabase.dev/docs/upgrading/0-40/";

/** The advisory lock the move and the sync take. */
const LOCK_KEY = "hashtext('corabase_schema_rename')";

export type CoraSchemaState = "fresh" | "legacy" | "current" | "conflict";

export interface CoraSchemaFacts {
    state: CoraSchemaState;
    /** Whether `rebase` exists and is the compatibility schema. */
    compat: boolean;
}

/** One catalogue read: which of the two schemas exist, and what `rebase` is. */
export async function readCoraSchemaState(run: RawSqlRunner): Promise<CoraSchemaFacts> {
    const [row] = await run(`
        SELECT to_regnamespace('${CORABASE_SCHEMA}') IS NOT NULL AS cora,
               to_regnamespace('${LEGACY_CORABASE_SCHEMA}') IS NOT NULL AS legacy,
               COALESCE(obj_description(to_regnamespace('${LEGACY_CORABASE_SCHEMA}'), 'pg_namespace'), '') AS note
    `);
    const cora = row?.cora === true;
    const legacy = row?.legacy === true;
    const compat = legacy && String(row?.note ?? "").startsWith(COMPAT_SCHEMA_MARKER);
    if (!cora && !legacy) return { state: "fresh", compat: false };
    if (!cora) return { state: compat ? "fresh" : "legacy", compat };
    return { state: legacy && !compat ? "conflict" : "current", compat };
}

/** Thrown when the database holds both schemas and neither is the compatibility one. */
export class CoraSchemaConflictError extends Error {
    constructor() {
        super(
            `This database has a "${CORABASE_SCHEMA}" schema and a "${LEGACY_CORABASE_SCHEMA}" schema, and the ` +
            `"${LEGACY_CORABASE_SCHEMA}" one is not the compatibility schema Corabase makes when it moves a database ` +
            `to "${CORABASE_SCHEMA}" (0.40). Something created it afterwards — a migration file written by an older ` +
            "release, or an older runtime booted against a new database. Corabase does not merge two schemas on its own.\n\n" +
            `Compare them, move anything you need from "${LEGACY_CORABASE_SCHEMA}" into "${CORABASE_SCHEMA}", then ` +
            `drop "${LEGACY_CORABASE_SCHEMA}" (or rename it out of the way) and restart. The next boot rebuilds the ` +
            "compatibility schema."
        );
        this.name = "CoraSchemaConflictError";
    }
}

/** Thrown by a boot that may not change the database, against one that still has to be moved. */
export class LegacySchemaNotMovedError extends Error {
    constructor() {
        super(
            `This database still has the pre-0.40 "${LEGACY_CORABASE_SCHEMA}" schema, and this process does not ` +
            `provision the schema, so it was not moved to "${CORABASE_SCHEMA}". Let a provisioning process do it ` +
            "(a boot with provisioning on, `cora db push` or `cora db migrate`), or run it on its own:\n\n" +
            "  cora db schema-rename\n\n" +
            "See https://corabase.dev/docs/upgrading/0-40/"
        );
        this.name = "LegacySchemaNotMovedError";
    }
}

export interface MoveResult {
    /** Whether this call renamed the schema. */
    renamed: boolean;
    /** The views the compatibility schema was given, `rebase.<table>`. */
    views: string[];
}

/**
 * Move a legacy database to `cora`, and build the compatibility schema; a
 * no-op on any other state. Runs on ONE connection, in one transaction under
 * an advisory lock, so two processes booting at once rename once and a
 * failure leaves the database as it was.
 *
 * @param session a runner bound to a single connection (not a pool).
 */
export async function moveLegacySchema(session: RawSqlRunner, options: { authSchemaVersion: number }): Promise<MoveResult> {
    const before = await readCoraSchemaState(session);
    if (before.state === "conflict") throw new CoraSchemaConflictError();
    if (before.state !== "legacy") return { renamed: false, views: [] };

    await session("BEGIN");
    try {
        await session(`SELECT pg_advisory_xact_lock(${LOCK_KEY})`);
        const facts = await readCoraSchemaState(session);
        if (facts.state === "conflict") throw new CoraSchemaConflictError();
        if (facts.state !== "legacy") {
            await session("COMMIT");
            return { renamed: false, views: [] };
        }
        await session(`ALTER SCHEMA ${LEGACY_CORABASE_SCHEMA} RENAME TO ${CORABASE_SCHEMA}`);
        await createCompatSchema(session);
        const views = await createCompatViews(session, { allTables: true });
        await stampMoved(session, options.authSchemaVersion);
        await syncCompatFunctions(session);
        await session("COMMIT");
        logger.info(
            `Moved the "${LEGACY_CORABASE_SCHEMA}" schema to "${CORABASE_SCHEMA}" (0.40). The old names keep working ` +
            `through the "${LEGACY_CORABASE_SCHEMA}" compatibility schema: ${views.length} view(s) and a wrapper per function.`
        );
        return { renamed: true, views };
    } catch (err) {
        await session("ROLLBACK").catch(() => undefined);
        throw err;
    }
}

/**
 * Keep the compatibility schema in step with `cora`: create it when missing,
 * give it the `schema_meta` view, and a wrapper or copy for every function
 * `cora` holds. Cheap when nothing changed. Run once provisioning has created
 * the RLS helpers, so they have wrappers from the first boot on.
 *
 * @param session a runner bound to a single connection (not a pool).
 */
export async function syncCompatSchema(session: RawSqlRunner): Promise<void> {
    const facts = await readCoraSchemaState(session);
    if (facts.state === "conflict") throw new CoraSchemaConflictError();
    if (facts.state === "legacy" || facts.state === "fresh") return;
    await session("BEGIN");
    try {
        await session(`SELECT pg_advisory_xact_lock(${LOCK_KEY})`);
        const again = await readCoraSchemaState(session);
        if (again.state !== "current") {
            await session("COMMIT");
            return;
        }
        if (!again.compat) await createCompatSchema(session);
        await createCompatViews(session, { allTables: false });
        await syncCompatViewGrants(session);
        await syncCompatFunctions(session);
        await session("COMMIT");
    } catch (err) {
        await session("ROLLBACK").catch(() => undefined);
        throw err;
    }
}

async function createCompatSchema(session: RawSqlRunner): Promise<void> {
    await session(`CREATE SCHEMA IF NOT EXISTS ${LEGACY_CORABASE_SCHEMA}`);
    await session(`COMMENT ON SCHEMA ${LEGACY_CORABASE_SCHEMA} IS ${literal(COMPAT_SCHEMA_COMMENT)}`);
    // Whoever may use `cora` may use the compatibility schema: the same
    // USAGE grants, so a request role reaches `rebase.uid()` as it reaches
    // `cora.uid()`.
    const grantees = await session(`
        SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(r.rolname) END AS grantee
        FROM pg_namespace n
        CROSS JOIN LATERAL aclexplode(n.nspacl) a
        LEFT JOIN pg_roles r ON r.oid = a.grantee
        WHERE n.nspname = '${CORABASE_SCHEMA}' AND a.privilege_type = 'USAGE'
          AND a.grantee <> n.nspowner
    `);
    for (const row of grantees) await session(`GRANT USAGE ON SCHEMA ${LEGACY_CORABASE_SCHEMA} TO ${String(row.grantee)}`);
}

/** Whether this server has `security_invoker` views (PostgreSQL 15). */
async function hasSecurityInvoker(session: RawSqlRunner): Promise<boolean> {
    const [row] = await session("SELECT current_setting('server_version_num')::int >= 150000 AS invoker");
    return row?.invoker === true;
}

/**
 * Views in the compatibility schema over `cora`'s tables: every table at the
 * rename (`allTables`), and otherwise `schema_meta` alone — the sentinel an
 * older runtime reads its stamp through. A name the compatibility schema
 * already has is left as it is.
 */
async function createCompatViews(
    session: RawSqlRunner,
    options: { allTables: boolean; names?: string[] }
): Promise<string[]> {
    const invoker = await hasSecurityInvoker(session);
    const only = options.names
        ? `AND c.relname IN (${options.names.length > 0 ? options.names.map(literal).join(", ") : "NULL"})`
        : options.allTables ? "" : "AND c.relname = 'schema_meta'";
    const tables = await session(`
        SELECT c.relname AS name
        FROM pg_class c
        WHERE c.relnamespace = to_regnamespace('${CORABASE_SCHEMA}')
          AND c.relkind IN ('r', 'p')
          ${only}
          AND NOT EXISTS (SELECT 1 FROM pg_class o
                          WHERE o.relnamespace = to_regnamespace('${LEGACY_CORABASE_SCHEMA}') AND o.relname = c.relname)
        ORDER BY 1
    `);
    const made: string[] = [];
    for (const row of tables) {
        const name = String(row.name);
        await session(
            `CREATE VIEW ${LEGACY_CORABASE_SCHEMA}.${ident(name)}${invoker ? " WITH (security_invoker = true)" : ""} ` +
            `AS SELECT * FROM ${CORABASE_SCHEMA}.${ident(name)}`
        );
        made.push(`${LEGACY_CORABASE_SCHEMA}.${name}`);
    }
    if (made.length > 0) await syncCompatViewGrants(session);
    return made;
}

/**
 * Take the compatibility views over `cora`'s tables out of the way of a
 * migration, and give back the function that puts them back. A view of
 * `SELECT *` pins every column it shows: while it exists, Postgres refuses to
 * change a column's type or drop one (`cannot alter type of a column used by
 * a view or rule`), which is what an auth migration on an old database does.
 * `schema_meta` stays: it is what an older runtime reads its refusal from. A
 * view something of yours depends on stays too (`RESTRICT`); the migration
 * then fails as it would have, and says why.
 *
 * Between the two calls a process of the previous release finds no
 * `rebase.<table>`: a migration that has to run is the moment it could not
 * have served on anyway.
 *
 * @param session a runner on the connection the migration runs on.
 */
export async function liftCompatViews(session: RawSqlRunner): Promise<() => Promise<void>> {
    const [compat] = await session(`SELECT obj_description(to_regnamespace('${LEGACY_CORABASE_SCHEMA}'), 'pg_namespace') AS note`);
    if (typeof compat?.note !== "string" || !compat.note.startsWith(COMPAT_SCHEMA_MARKER)) return async () => undefined;
    const views = await session(`
        SELECT v.relname AS name
        FROM pg_class v
        JOIN pg_class t ON t.relnamespace = to_regnamespace('${CORABASE_SCHEMA}') AND t.relname = v.relname AND t.relkind IN ('r', 'p')
        WHERE v.relnamespace = to_regnamespace('${LEGACY_CORABASE_SCHEMA}') AND v.relkind = 'v' AND v.relname <> 'schema_meta'
        ORDER BY 1
    `);
    const lifted: string[] = [];
    for (const row of views) {
        const name = String(row.name);
        try {
            await session(`DROP VIEW ${LEGACY_CORABASE_SCHEMA}.${ident(name)} RESTRICT`);
            lifted.push(name);
        } catch {
            // Something depends on it: left as it is.
        }
    }
    return async () => {
        if (lifted.length > 0) await createCompatViews(session, { allTables: true, names: lifted });
    };
}

/**
 * A compatibility view carries the grants of the table it shows, and nothing
 * else — on every boot, because a previous release booted against this
 * database grants on whole schemas, and on a server without
 * `security_invoker` a view runs with its owner's rights. There, nothing but
 * `schema_meta` is granted at all.
 */
async function syncCompatViewGrants(session: RawSqlRunner): Promise<void> {
    const invoker = await hasSecurityInvoker(session);
    const views = await session(`
        SELECT v.relname AS name, t.oid AS table_oid
        FROM pg_class v
        JOIN pg_class t ON t.relnamespace = to_regnamespace('${CORABASE_SCHEMA}') AND t.relname = v.relname
        WHERE v.relnamespace = to_regnamespace('${LEGACY_CORABASE_SCHEMA}') AND v.relkind = 'v'
    `);
    for (const view of views) {
        const name = `${LEGACY_CORABASE_SCHEMA}.${ident(String(view.name))}`;
        const others = await session(`
            SELECT DISTINCT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(a.grantee)) END AS grantee
            FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
            WHERE c.oid = '${name}'::regclass AND a.grantee <> c.relowner
        `);
        for (const row of others) await session(`REVOKE ALL ON ${name} FROM ${String(row.grantee)}`);
        if (!invoker && String(view.name) !== "schema_meta") continue;
        const grants = await session(`
            SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(a.grantee)) END AS grantee,
                   a.privilege_type AS privilege
            FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
            WHERE c.oid = ${Number(view.table_oid)} AND a.grantee <> c.relowner
              AND a.privilege_type IN ('SELECT', 'INSERT', 'UPDATE', 'DELETE')
        `);
        for (const row of grants) await session(`GRANT ${String(row.privilege)} ON ${name} TO ${String(row.grantee)}`);
    }
}

/**
 * A wrapper (or copy) in the compatibility schema for every function in
 * `cora`, recreated when its definition no longer matches. Plain functions
 * with only `IN` arguments are wrapped; everything else — trigger and event
 * trigger functions, `OUT` arguments, procedures — is copied from
 * `pg_get_functiondef`.
 */
async function syncCompatFunctions(session: RawSqlRunner): Promise<void> {
    const functions = await session(`
        SELECT p.oid::int AS oid,
               p.proname AS name,
               pg_get_function_arguments(p.oid) AS args,
               pg_get_function_identity_arguments(p.oid) AS identity,
               pg_get_function_result(p.oid) AS result,
               p.prokind AS kind,
               p.prorettype IN ('trigger'::regtype, 'event_trigger'::regtype) AS trigger,
               p.proretset AS setof,
               p.provolatile AS volatility,
               p.proparallel AS parallel,
               p.proisstrict AS strict,
               p.pronargs AS nargs,
               COALESCE(p.proargmodes::text[], ARRAY[]::text[]) AS modes,
               p.provariadic <> 0 AS variadic,
               md5(pg_get_functiondef(p.oid)) AS digest
        FROM pg_proc p
        WHERE p.pronamespace = to_regnamespace('${CORABASE_SCHEMA}')
          AND p.prokind IN ('f', 'p')
        ORDER BY p.proname, p.oid
    `);
    for (const fn of functions) {
        const name = String(fn.name);
        const identity = String(fn.identity);
        const target = `${LEGACY_CORABASE_SCHEMA}.${ident(name)}(${identity})`;
        const kind = fn.kind === "p" ? "PROCEDURE" : "FUNCTION";
        // Recreated only when the function it mirrors changed: the digest of
        // that function's definition rides on the compatibility one's comment.
        const stamp = `${COMPAT_SCHEMA_MARKER} ${String(fn.digest)}`;
        // Looked up in the catalog, not with to_regprocedure: the identity
        // arguments carry parameter names (`p_queue text`), which a
        // regprocedure literal refuses as a syntax error.
        const [existing] = await session(`
            SELECT true AS present, obj_description(p.oid, 'pg_proc') AS note
            FROM pg_proc p
            WHERE p.pronamespace = to_regnamespace('${LEGACY_CORABASE_SCHEMA}')
              AND p.proname = ${literal(name)}
              AND pg_get_function_identity_arguments(p.oid) = ${literal(identity)}
        `);
        if (existing?.present === true && existing.note === stamp) continue;
        const modes = (Array.isArray(fn.modes) ? fn.modes : []).map(String);
        const wrappable = fn.kind === "f" && fn.trigger !== true && modes.every((mode) => mode === "i")
            && !/\b(anyelement|anyarray|anynonarray|anyenum|anyrange|anymultirange|anycompatible\w*|internal)\b/i
                .test(`${identity} ${String(fn.result)}`);
        const statement = wrappable ? wrapperFor(fn, name) : await copyOf(session, Number(fn.oid));
        if (!statement) continue;
        // Replaced in place where Postgres allows it, so a policy or view of
        // yours that depends on the wrapper keeps it. Only a changed result
        // type needs a drop, and a drop something depends on is refused: then
        // the old wrapper stays, said once, and the boot goes on. Each try in
        // a savepoint, since this runs inside the move's transaction.
        let done = await attempt(session, async () => {
            await session(statement);
        });
        if (!done && existing?.present === true) {
            done = await attempt(session, async () => {
                await session(`DROP ${kind} ${target}`);
                await session(statement);
            });
        }
        if (!done) {
            logger.warn(
                `⚠️ The compatibility function ${target} could not be brought in step with ${CORABASE_SCHEMA}.${name}: ` +
                "something depends on its old definition. It keeps working as it was; drop what depends on it, or point that at the " +
                `${CORABASE_SCHEMA} name, and the next boot replaces it.`
            );
            continue;
        }
        await session(`COMMENT ON ${kind} ${target} IS ${literal(stamp)}`);
        await mirrorExecuteGrants(session, Number(fn.oid), target);
    }
}

/** Run `work` in a savepoint; `false`, and nothing of it kept, if it fails. */
async function attempt(session: RawSqlRunner, work: () => Promise<void>): Promise<boolean> {
    await session("SAVEPOINT corabase_compat");
    try {
        await work();
        await session("RELEASE SAVEPOINT corabase_compat");
        return true;
    } catch {
        await session("ROLLBACK TO SAVEPOINT corabase_compat");
        await session("RELEASE SAVEPOINT corabase_compat");
        return false;
    }
}

function wrapperFor(fn: Record<string, unknown>, name: string): string {
    const nargs = Number(fn.nargs);
    const params = Array.from({ length: nargs }, (_, i) =>
        `${fn.variadic === true && i === nargs - 1 ? "VARIADIC " : ""}$${i + 1}`).join(", ");
    const call = `${CORABASE_SCHEMA}.${ident(name)}(${params})`;
    const result = String(fn.result);
    const body = fn.setof === true || /^TABLE\(/i.test(result) ? `SELECT * FROM ${call}` : `SELECT ${call}`;
    const volatility = fn.volatility === "i" ? "IMMUTABLE" : fn.volatility === "s" ? "STABLE" : "VOLATILE";
    const parallel = fn.parallel === "s" ? "SAFE" : fn.parallel === "r" ? "RESTRICTED" : "UNSAFE";
    return `CREATE OR REPLACE FUNCTION ${LEGACY_CORABASE_SCHEMA}.${ident(name)}(${String(fn.args)}) ` +
        `RETURNS ${result} LANGUAGE sql ${volatility}${fn.strict === true ? " STRICT" : ""} PARALLEL ${parallel} ` +
        `AS $corabase_compat$ ${body} $corabase_compat$`;
}

async function copyOf(session: RawSqlRunner, oid: number): Promise<string | undefined> {
    const [row] = await session(`SELECT pg_get_functiondef(${oid}) AS def`);
    const def = String(row?.def ?? "");
    const header = new RegExp(`^(CREATE OR REPLACE (?:FUNCTION|PROCEDURE) )(?:"${CORABASE_SCHEMA}"|${CORABASE_SCHEMA})\\.`);
    if (!header.test(def)) return undefined;
    return def.replace(header, `$1${LEGACY_CORABASE_SCHEMA}.`);
}

/** The compatibility function gets exactly the EXECUTE grants of the one it mirrors. */
async function mirrorExecuteGrants(session: RawSqlRunner, sourceOid: number, target: string): Promise<void> {
    const [source] = await session(`SELECT proacl IS NULL AS public_default FROM pg_proc WHERE oid = ${sourceOid}`);
    if (source?.public_default === true) return;
    await session(`REVOKE ALL ON FUNCTION ${target} FROM PUBLIC`);
    const grants = await session(`
        SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(a.grantee)) END AS grantee
        FROM pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) a
        WHERE p.oid = ${sourceOid} AND a.privilege_type = 'EXECUTE' AND a.grantee <> p.proowner
    `);
    for (const row of grants) await session(`GRANT EXECUTE ON FUNCTION ${target} TO ${String(row.grantee)}`);
}

/**
 * The auth schema stamp that makes a runtime of 0.39 or earlier refuse this
 * database, written with the rename — in the same transaction — so there is
 * no moment at which the schema has moved and the stamp has not. Only where
 * the auth tables moved with it: a project whose users table lives in a
 * schema of its own keeps its stamp there, and the boot raises it.
 */
async function stampMoved(session: RawSqlRunner, version: number): Promise<void> {
    const [row] = await session(`
        SELECT to_regclass('${CORABASE_SCHEMA}.schema_meta') IS NOT NULL AS meta,
               to_regclass('${CORABASE_SCHEMA}.users') IS NOT NULL AS users
    `);
    if (row?.meta !== true || row?.users !== true) return;
    // Only the stamp the previous release writes is raised: a database
    // stamped lower, or not at all, still has auth migrations to run, and a
    // stamp of 3 here would tell the same boot they had run. Its auth step
    // stamps it once they have.
    await session(`
        UPDATE ${CORABASE_SCHEMA}.schema_meta SET value = '${version}', updated_at = NOW()
        WHERE key = 'auth_schema_version' AND value = '${version - 1}'
    `);
}

/** What {@link revertCoraSchema} did, or what stopped it. */
export interface RevertResult {
    reverted: boolean;
    reason?: string;
}

/**
 * Move a database back to `rebase`, for a rollback to 0.39: drop the
 * compatibility schema object by object (`RESTRICT`, so anything of yours
 * that depends on one of them stops it, named in the error), rename `cora`
 * to `rebase`, lower the auth stamp to 2 and put back the request roles the
 * previous release recorded. One transaction: a refusal changes nothing.
 *
 * @param session a runner bound to a single connection (not a pool).
 */
export async function revertCoraSchema(session: RawSqlRunner): Promise<RevertResult> {
    const facts = await readCoraSchemaState(session);
    if (facts.state === "legacy") return { reverted: false, reason: `already on "${LEGACY_CORABASE_SCHEMA}"` };
    if (facts.state === "fresh") return { reverted: false, reason: "no Corabase schema here" };
    if (facts.state === "conflict") throw new CoraSchemaConflictError();
    await session("BEGIN");
    try {
        await session(`SELECT pg_advisory_xact_lock(${LOCK_KEY})`);
        if (facts.compat) {
            const views = await session(`SELECT c.relname AS name FROM pg_class c
                WHERE c.relnamespace = to_regnamespace('${LEGACY_CORABASE_SCHEMA}') AND c.relkind = 'v' ORDER BY 1`);
            for (const row of views) await session(`DROP VIEW ${LEGACY_CORABASE_SCHEMA}.${ident(String(row.name))} RESTRICT`);
            const functions = await session(`SELECT p.oid::regprocedure::text AS signature, p.prokind AS kind FROM pg_proc p
                WHERE p.pronamespace = to_regnamespace('${LEGACY_CORABASE_SCHEMA}') ORDER BY 1`);
            for (const row of functions) {
                await session(`DROP ${row.kind === "p" ? "PROCEDURE" : "FUNCTION"} ${String(row.signature)} RESTRICT`);
            }
            await session(`DROP SCHEMA ${LEGACY_CORABASE_SCHEMA} RESTRICT`);
        }
        await session(`ALTER SCHEMA ${CORABASE_SCHEMA} RENAME TO ${LEGACY_CORABASE_SCHEMA}`);
        const [meta] = await session(`SELECT to_regclass('${LEGACY_CORABASE_SCHEMA}.schema_meta') IS NOT NULL AS present`);
        if (meta?.present === true) {
            await session(`UPDATE ${LEGACY_CORABASE_SCHEMA}.schema_meta SET value = '2', updated_at = NOW()
                WHERE key = 'auth_schema_version' AND value ~ '^[0-9]+$' AND value::int > 2`);
            const [legacy] = await session(`SELECT value FROM ${LEGACY_CORABASE_SCHEMA}.schema_meta WHERE key = 'legacy_request_roles'`);
            if (legacy?.value !== undefined && String(legacy.value) !== "") {
                await session(`UPDATE ${LEGACY_CORABASE_SCHEMA}.schema_meta SET value = ${literal(String(legacy.value))}, updated_at = NOW()
                    WHERE key = 'request_roles'`);
            } else {
                await session(`DELETE FROM ${LEGACY_CORABASE_SCHEMA}.schema_meta WHERE key = 'request_roles'`);
            }
            await session(`DELETE FROM ${LEGACY_CORABASE_SCHEMA}.schema_meta WHERE key = 'legacy_request_roles'`);
        }
        await session("COMMIT");
        return { reverted: true };
    } catch (err) {
        await session("ROLLBACK").catch(() => undefined);
        throw err;
    }
}

const ident = (name: string): string => (/^[a-z_][a-z0-9_$]*$/.test(name) ? name : `"${name.replace(/"/g, "\"\"")}"`);
const literal = (value: string): string => `'${value.replace(/'/g, "''")}'`;
