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
 *   beyond their owner's. Which tables got one is recorded in
 *   `cora.schema_meta` ({@link COMPAT_VIEWS_KEY}), so a view a migration took
 *   out of the way and never put back (a crash in between) is rebuilt by the
 *   next sync.
 *
 * Functions an extension owns, and functions in C or `internal`, are neither
 * wrapped nor copied: a copy of a C function needs a superuser, and an
 * extension's functions are the extension's business.
 *
 * Everything in it belongs to whoever owns what it mirrors — the schema to the
 * owner of `cora`, a view to the owner of its table, a wrapper to the owner of
 * its function — not to whoever ran the move. An admin or superuser moving the
 * database (`cora db schema-rename --database-url <admin>`) would otherwise
 * leave objects the app role cannot keep in step on its next boot. What the
 * running role may not change is skipped, named in one warning.
 *
 * The move, the sync and the revert take one session-level advisory lock
 * before their transaction begins, never inside it: a transaction already
 * open when another process commits the rename still resolves `rebase` from
 * its cached catalogue, and would try the rename again.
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

/** The advisory lock the move, the sync and the revert take. */
const LOCK_KEY = "hashtext('corabase_schema_rename')";

/** The `cora.schema_meta` key listing the tables that got a compatibility view at the rename (a JSON array of names). */
export const COMPAT_VIEWS_KEY = "compat_views";

/**
 * Run `work` holding {@link LOCK_KEY} for the session. Taken BEFORE the
 * transaction `work` opens: Postgres takes in another session's catalogue
 * changes when a transaction starts, so a transaction begun before another
 * process committed the rename and then made to wait for the lock would still
 * see `rebase` — and rename it again ("schema cora already exists").
 */
async function underLock<T>(session: RawSqlRunner, work: () => Promise<T>): Promise<T> {
    await session(`SELECT pg_advisory_lock(${LOCK_KEY})`);
    try {
        return await work();
    } finally {
        await session(`SELECT pg_advisory_unlock(${LOCK_KEY})`).catch(() => undefined);
    }
}

/** `work` in one transaction: committed when it returns, rolled back when it throws. */
async function inTransaction<T>(session: RawSqlRunner, work: () => Promise<T>): Promise<T> {
    await session("BEGIN");
    try {
        const result = await work();
        await session("COMMIT");
        return result;
    } catch (err) {
        await session("ROLLBACK").catch(() => undefined);
        throw err;
    }
}

/** One warning naming what the running role could not bring in step. */
function warnSkipped(skipped: string[]): void {
    if (skipped.length === 0) return;
    logger.warn(
        `⚠️ The "${LEGACY_CORABASE_SCHEMA}" compatibility schema was not fully brought in step with "${CORABASE_SCHEMA}": ` +
        `this database role may not change ${skipped.join(", ")}. What is there keeps working as it was. Run ` +
        "`cora db schema-rename` once as their owner or a superuser: it gives them to the owners of what they mirror, " +
        "and later boots keep them in step."
    );
}

export type CoraSchemaState = "fresh" | "legacy" | "current" | "conflict";

export interface CoraSchemaFacts {
    state: CoraSchemaState;
    /** Whether `rebase` exists and is the compatibility schema. */
    compat: boolean;
}

/** One catalogue read: which of the two schemas exist, and what `corabase` is. */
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

/** What {@link assertLegacySchemaMovable} found: who runs, who owns `rebase`, and what is missing. */
export interface LegacySchemaMoveRights {
    connection: string;
    owner: string;
    database: string;
    /** Whether this connection holds the owner's privileges (or is a superuser). */
    owns: boolean;
    /** Whether this connection may create schemas in the database, which `ALTER SCHEMA … RENAME` asks for. */
    mayCreate: boolean;
}

/**
 * Thrown, before anything is changed, when this connection may not rename the
 * pre-0.40 `rebase` schema: another role owns it, or this one may not create
 * schemas in the database. A DML-only application role is the usual case: the
 * owner moves the database once, and the application role boots afterwards.
 */
export class LegacySchemaOwnerRequiredError extends Error {
    readonly rights: LegacySchemaMoveRights;

    constructor(rights: LegacySchemaMoveRights) {
        const missing = [
            ...(rights.owns ? [] : [`the schema belongs to "${rights.owner}"`]),
            ...(rights.mayCreate ? [] : [`"${rights.connection}" may not create schemas in database "${rights.database}"`])
        ].join(", and ");
        super(
            `This database still has the pre-0.40 "${LEGACY_CORABASE_SCHEMA}" schema, and the connection role ` +
            `"${rights.connection}" cannot move it to "${CORABASE_SCHEMA}": ${missing}. Nothing was changed.\n\n` +
            `The owner moves it once: run\n\n  cora db schema-rename --database-url <a connection string for "${rights.owner}">\n\n` +
            `or boot once with that connection string. Then "${rights.connection}" boots as it is. ` +
            "See https://corabase.dev/docs/upgrading/0-40/"
        );
        this.name = "LegacySchemaOwnerRequiredError";
        this.rights = rights;
    }
}

/**
 * Refuse, before anything is changed, a connection that could not rename the
 * pre-0.40 schema: `ALTER SCHEMA … RENAME` asks for the schema's owner's
 * privileges and for CREATE on the database. Without this the move failed
 * halfway into its transaction with Postgres's bare "must be owner of schema
 * rebase", or a check that ran first told a story about request roles that
 * was not this database's. No-op when there is no `rebase` schema.
 */
export async function assertLegacySchemaMovable(run: RawSqlRunner): Promise<void> {
    const [row] = await run(`
        SELECT current_user AS connection,
               current_database() AS database,
               pg_get_userbyid(n.nspowner) AS owner,
               pg_has_role(current_user, n.nspowner, 'USAGE') AS owns,
               has_database_privilege(current_database(), 'CREATE') AS may_create
        FROM pg_namespace n
        WHERE n.nspname = '${LEGACY_CORABASE_SCHEMA}'
    `);
    if (!row) return;
    const owns = row.owns === true;
    const mayCreate = row.may_create === true;
    if (owns && mayCreate) return;
    throw new LegacySchemaOwnerRequiredError({
        connection: String(row.connection),
        owner: String(row.owner),
        database: String(row.database),
        owns,
        mayCreate
    });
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

    const skipped: string[] = [];
    const views = await underLock(session, () => inTransaction(session, async () => {
        const facts = await readCoraSchemaState(session);
        if (facts.state === "conflict") throw new CoraSchemaConflictError();
        if (facts.state !== "legacy") return null;
        await session(`ALTER SCHEMA ${LEGACY_CORABASE_SCHEMA} RENAME TO ${CORABASE_SCHEMA}`);
        await createCompatSchema(session);
        const made = await createCompatViews(session, { allTables: true }, skipped);
        await recordCompatViews(session, made);
        await stampMoved(session, options.authSchemaVersion);
        await syncCompatFunctions(session, skipped);
        await alignCompatOwners(session);
        await grantOwnerUsage(session, skipped);
        return made;
    }));
    warnSkipped(skipped);
    if (views === null) return { renamed: false, views: [] };
    logger.info(
        `Moved the "${LEGACY_CORABASE_SCHEMA}" schema to "${CORABASE_SCHEMA}" (0.40). The old names keep working ` +
        `through the "${LEGACY_CORABASE_SCHEMA}" compatibility schema: ${views.length} view(s) and a wrapper per function.`
    );
    return { renamed: true, views };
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
    const skipped: string[] = [];
    await underLock(session, () => inTransaction(session, async () => {
        const again = await readCoraSchemaState(session);
        if (again.state !== "current") return;
        if (!again.compat) await createCompatSchema(session);
        // A role without USAGE on the compatibility schema cannot name
        // anything in it: one that an admin or superuser made and never
        // handed over. Said, not thrown — the boot has nothing to fix here.
        const [usable] = await session(`SELECT has_schema_privilege('${LEGACY_CORABASE_SCHEMA}', 'USAGE') AS ok`);
        if (usable?.ok !== true) {
            skipped.push(`schema ${LEGACY_CORABASE_SCHEMA}`);
            return;
        }
        await createCompatViews(session, { allTables: false }, skipped);
        await restoreRecordedViews(session, skipped);
        await syncCompatViewGrants(session, skipped);
        await syncCompatFunctions(session, skipped);
        await alignCompatOwners(session);
        await grantOwnerUsage(session, skipped);
    }));
    warnSkipped(skipped);
}

async function createCompatSchema(session: RawSqlRunner): Promise<void> {
    // Owned by the owner of `cora`, not by whoever runs this, where this role
    // holds that owner's privileges: otherwise a move run as an admin leaves a
    // schema the app role cannot keep in step.
    const [cora] = await session(`
        SELECT quote_ident(pg_get_userbyid(nspowner)) AS owner, pg_has_role(current_user, nspowner, 'USAGE') AS mine
        FROM pg_namespace WHERE nspname = '${CORABASE_SCHEMA}'
    `);
    const given = cora?.mine === true && await attempt(session, async () => {
        await session(`CREATE SCHEMA IF NOT EXISTS ${LEGACY_CORABASE_SCHEMA} AUTHORIZATION ${String(cora.owner)}`);
    });
    if (!given) await session(`CREATE SCHEMA IF NOT EXISTS ${LEGACY_CORABASE_SCHEMA}`);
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

/**
 * The owner of `cora` may always use the compatibility schema — it owns the
 * tables behind the views — however the schema came to be owned by someone
 * else (a move as an admin that could not hand it over).
 */
async function grantOwnerUsage(session: RawSqlRunner, skipped: string[]): Promise<void> {
    const [row] = await session(`
        SELECT quote_ident(pg_get_userbyid(c.nspowner)) AS owner,
               has_schema_privilege(c.nspowner, l.oid, 'USAGE') AS granted,
               pg_has_role(current_user, l.nspowner, 'USAGE') AS mine
        FROM pg_namespace c, pg_namespace l
        WHERE c.nspname = '${CORABASE_SCHEMA}' AND l.nspname = '${LEGACY_CORABASE_SCHEMA}'
    `);
    if (!row || row.granted === true) return;
    if (row.mine !== true) {
        skipped.push(`schema ${LEGACY_CORABASE_SCHEMA} (USAGE for ${String(row.owner)})`);
        return;
    }
    await session(`GRANT USAGE ON SCHEMA ${LEGACY_CORABASE_SCHEMA} TO ${String(row.owner)}`);
}

/**
 * Give the compatibility schema to the owner of `cora`, each view to the
 * owner of its table and each wrapper or copy to the owner of its function,
 * where this role may: it holds the current owner's privileges and is a
 * member of the new one (a superuser always). Inside a transaction only — each
 * change runs in a savepoint, so one Postgres still refuses changes nothing.
 */
async function alignCompatOwners(session: RawSqlRunner): Promise<void> {
    const may = (current: string, wanted: string) =>
        `pg_has_role(current_user, ${current}, 'USAGE') AND pg_has_role(current_user, ${wanted}, 'MEMBER')`;
    const changes = await session(`
        SELECT 'SCHEMA ${LEGACY_CORABASE_SCHEMA}' AS object, quote_ident(pg_get_userbyid(c.nspowner)) AS owner
        FROM pg_namespace c, pg_namespace l
        WHERE c.nspname = '${CORABASE_SCHEMA}' AND l.nspname = '${LEGACY_CORABASE_SCHEMA}'
          AND l.nspowner <> c.nspowner AND ${may("l.nspowner", "c.nspowner")}
        UNION ALL
        SELECT 'VIEW ${LEGACY_CORABASE_SCHEMA}.' || quote_ident(v.relname), quote_ident(pg_get_userbyid(t.relowner))
        FROM pg_class v
        JOIN pg_class t ON t.relnamespace = to_regnamespace('${CORABASE_SCHEMA}') AND t.relname = v.relname AND t.relkind IN ('r', 'p')
        WHERE v.relnamespace = to_regnamespace('${LEGACY_CORABASE_SCHEMA}') AND v.relkind = 'v'
          AND v.relowner <> t.relowner AND ${may("v.relowner", "t.relowner")}
        UNION ALL
        SELECT 'ROUTINE ${LEGACY_CORABASE_SCHEMA}.' || quote_ident(w.proname) || '(' || pg_get_function_identity_arguments(w.oid) || ')',
               quote_ident(pg_get_userbyid(f.proowner))
        FROM pg_proc w
        JOIN pg_proc f ON f.pronamespace = to_regnamespace('${CORABASE_SCHEMA}') AND f.proname = w.proname AND f.proargtypes = w.proargtypes
        WHERE w.pronamespace = to_regnamespace('${LEGACY_CORABASE_SCHEMA}')
          AND w.proowner <> f.proowner AND ${may("w.proowner", "f.proowner")}
    `);
    for (const row of changes) {
        await attempt(session, async () => {
            await session(`ALTER ${String(row.object)} OWNER TO ${String(row.owner)}`);
        });
    }
}

/** Record, in `cora.schema_meta`, the tables the rename gave a view ({@link COMPAT_VIEWS_KEY}). */
async function recordCompatViews(session: RawSqlRunner, views: string[]): Promise<void> {
    const meta = await schemaMetaAccess(session);
    if (!meta.write) return;
    const value = literal(JSON.stringify(views.map((view) => view.slice(LEGACY_CORABASE_SCHEMA.length + 1))));
    await session(`UPDATE ${CORABASE_SCHEMA}.schema_meta SET value = ${value}, updated_at = NOW() WHERE key = '${COMPAT_VIEWS_KEY}'`);
    await session(`
        INSERT INTO ${CORABASE_SCHEMA}.schema_meta (key, value)
        SELECT '${COMPAT_VIEWS_KEY}', ${value}
        WHERE NOT EXISTS (SELECT 1 FROM ${CORABASE_SCHEMA}.schema_meta WHERE key = '${COMPAT_VIEWS_KEY}')
    `);
}

/**
 * Rebuild a view the rename made that is missing now, for a table `cora`
 * still has: {@link liftCompatViews} drops them for a migration and puts them
 * back afterwards, and a process that died in between never did.
 */
async function restoreRecordedViews(session: RawSqlRunner, skipped: string[]): Promise<void> {
    const names = await readRecordedViews(session);
    if (names.length > 0) await createCompatViews(session, { allTables: true, names }, skipped);
}

/** Whether `cora.schema_meta` exists, and whether this role may read and write it. Looked up without naming the schema. */
async function schemaMetaAccess(session: RawSqlRunner): Promise<{ read: boolean; write: boolean }> {
    const [row] = await session(`
        SELECT has_table_privilege(c.oid, 'SELECT') AS read,
               has_table_privilege(c.oid, 'SELECT') AND has_table_privilege(c.oid, 'INSERT') AND has_table_privilege(c.oid, 'UPDATE') AS write
        FROM pg_class c
        WHERE c.relnamespace = to_regnamespace('${CORABASE_SCHEMA}') AND c.relname = 'schema_meta' AND c.relkind IN ('r', 'p')
    `);
    return { read: row?.read === true, write: row?.write === true };
}

function recordedNames(value: unknown): string[] {
    if (typeof value !== "string") return [];
    try {
        const parsed: unknown = JSON.parse(value);
        return Array.isArray(parsed) ? parsed.filter((name): name is string => typeof name === "string") : [];
    } catch {
        return [];
    }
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
 * already has is left as it is. Where this role may not create in the
 * compatibility schema, the views it would make are named in `skipped`.
 */
async function createCompatViews(
    session: RawSqlRunner,
    options: { allTables: boolean; names?: string[] },
    skipped: string[]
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
    if (tables.length === 0) return [];
    const [creatable] = await session(`SELECT has_schema_privilege('${LEGACY_CORABASE_SCHEMA}', 'CREATE') AS ok`);
    if (creatable?.ok !== true) {
        skipped.push(...tables.map((row) => `view ${LEGACY_CORABASE_SCHEMA}.${String(row.name)}`));
        return [];
    }
    const made: string[] = [];
    for (const row of tables) {
        const name = String(row.name);
        await session(
            `CREATE VIEW ${LEGACY_CORABASE_SCHEMA}.${ident(name)}${invoker ? " WITH (security_invoker = true)" : ""} ` +
            `AS SELECT * FROM ${CORABASE_SCHEMA}.${ident(name)}`
        );
        made.push(`${LEGACY_CORABASE_SCHEMA}.${name}`);
    }
    if (made.length > 0) await syncCompatViewGrants(session, skipped);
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
    const lifted = await dropCompatViews(session);
    return async () => {
        if (lifted.length === 0) return;
        const skipped: string[] = [];
        await createCompatViews(session, { allTables: true, names: lifted }, skipped);
        warnSkipped(skipped);
    };
}

/** The compatibility views over `cora`'s tables, `schema_meta` aside: the ones {@link dropCompatViews} takes out of the way. */
const LIFTABLE_VIEWS = `
    SELECT v.relname AS name
    FROM pg_class v
    JOIN pg_class t ON t.relnamespace = to_regnamespace('${CORABASE_SCHEMA}') AND t.relname = v.relname AND t.relkind IN ('r', 'p')
    WHERE v.relnamespace = to_regnamespace('${LEGACY_CORABASE_SCHEMA}') AND v.relkind = 'v' AND v.relname <> 'schema_meta'
`;

/** Drop every {@link LIFTABLE_VIEWS} view nothing depends on (`RESTRICT`), and name the ones dropped. */
async function dropCompatViews(session: RawSqlRunner): Promise<string[]> {
    const views = await session(`${LIFTABLE_VIEWS} ORDER BY 1`);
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
    return lifted;
}

/** The tables the rename gave a view, as recorded under {@link COMPAT_VIEWS_KEY}; none where this role may not read it. */
async function readRecordedViews(session: RawSqlRunner): Promise<string[]> {
    const meta = await schemaMetaAccess(session);
    if (!meta.read) return [];
    const [row] = await session(`SELECT value FROM ${CORABASE_SCHEMA}.schema_meta WHERE key = '${COMPAT_VIEWS_KEY}'`);
    return recordedNames(row?.value);
}

/**
 * Run `work` — DDL on tables that moved to `cora`, sent on this connection or
 * on others — with the compatibility views over those tables out of its way,
 * and put them back afterwards, whether it succeeded or not.
 *
 * A view of `SELECT *` pins every column of its table: while it exists,
 * Postgres refuses `ALTER COLUMN … TYPE` and `DROP COLUMN` ("cannot alter type
 * of a column used by a view or rule"), and a `DROP TABLE` without `CASCADE`
 * (2BP01). Every table that moved has one — the framework's, `users`, and every
 * table of yours declared `schema: "rebase"` — so `db push`, `db migrate` and
 * live schema editing wrap the DDL they run in this.
 *
 * Holds the advisory lock the move and the sync take, for the whole of `work`:
 * a process booting meanwhile waits to sync, rather than putting a view back
 * between two statements of the change. The views come back as they were made
 * — over what the table now has, with the table's grants — except for a table
 * that no longer exists; a view the rename recorded and something lost earlier
 * comes back too. Where the compatibility schema has no table views — the
 * database never moved, or a lift was never put back, which the next boot's
 * sync repairs — `work` runs as it is, after one catalogue read.
 *
 * Between the lift and the restore a process of the previous release finds no
 * `rebase.<table>`: what it reads there is what is being changed.
 *
 * @param session a runner bound to a single connection (not a pool), outside
 *        any transaction; `work` may use it too.
 */
export async function withCompatViewsLifted<T>(session: RawSqlRunner, work: () => Promise<T>): Promise<T> {
    const [facts] = await session(`
        SELECT COALESCE(obj_description(to_regnamespace('${LEGACY_CORABASE_SCHEMA}'), 'pg_namespace'), '') AS note,
               EXISTS (${LIFTABLE_VIEWS}) AS views
    `);
    if (!String(facts?.note ?? "").startsWith(COMPAT_SCHEMA_MARKER) || facts?.views !== true) return work();
    return underLock(session, async () => {
        const recorded = await readRecordedViews(session);
        const lifted = await dropCompatViews(session);
        try {
            return await work();
        } finally {
            await restoreLiftedViews(session, [...new Set([...lifted, ...recorded])]);
        }
    });
}

/**
 * Put back the views {@link withCompatViewsLifted} took away, owned as the sync
 * owns them. Never throws: what this cannot put back, the next boot's sync does
 * from the record, and saying so beats hiding the change's own outcome.
 */
async function restoreLiftedViews(session: RawSqlRunner, names: string[]): Promise<void> {
    if (names.length === 0) return;
    const skipped: string[] = [];
    try {
        const made = await createCompatViews(session, { allTables: true, names }, skipped);
        if (made.length > 0) await inTransaction(session, () => alignCompatOwners(session));
    } catch (err) {
        logger.warn(
            `⚠️ The "${LEGACY_CORABASE_SCHEMA}" compatibility views taken out of the way of a schema change could not all be put ` +
            `back (${err instanceof Error ? err.message : String(err)}). The next boot puts them back.`
        );
    }
    warnSkipped(skipped);
}

/**
 * A compatibility view carries the grants of the table it shows, and nothing
 * else — on every boot, because a previous release booted against this
 * database grants on whole schemas, and on a server without
 * `security_invoker` a view runs with its owner's rights. There, nothing but
 * `schema_meta` is granted at all. Changed only where it differs; a view
 * this role may not change and that differs is named in `skipped`.
 */
async function syncCompatViewGrants(session: RawSqlRunner, skipped: string[]): Promise<void> {
    const invoker = await hasSecurityInvoker(session);
    const views = await session(`
        SELECT v.relname AS name, v.oid AS view_oid, t.oid AS table_oid,
               pg_has_role(current_user, v.relowner, 'USAGE') AS mine
        FROM pg_class v
        JOIN pg_class t ON t.relnamespace = to_regnamespace('${CORABASE_SCHEMA}') AND t.relname = v.relname
        WHERE v.relnamespace = to_regnamespace('${LEGACY_CORABASE_SCHEMA}') AND v.relkind = 'v'
    `);
    const grantee = "CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(a.grantee)) END";
    for (const view of views) {
        const name = `${LEGACY_CORABASE_SCHEMA}.${ident(String(view.name))}`;
        const held = await session(`
            SELECT ${grantee} AS grantee, a.privilege_type AS privilege
            FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
            WHERE c.oid = ${Number(view.view_oid)} AND a.grantee <> c.relowner
        `);
        const wanted = !invoker && String(view.name) !== "schema_meta" ? [] : await session(`
            SELECT ${grantee} AS grantee, a.privilege_type AS privilege
            FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
            WHERE c.oid = ${Number(view.table_oid)} AND a.grantee <> c.relowner
              AND a.privilege_type IN ('SELECT', 'INSERT', 'UPDATE', 'DELETE')
        `);
        const key = (row: Record<string, unknown>) => `${String(row.grantee)} ${String(row.privilege)}`;
        const heldKeys = new Set(held.map(key));
        const wantedKeys = new Set(wanted.map(key));
        if (heldKeys.size === wantedKeys.size && [...wantedKeys].every((k) => heldKeys.has(k))) continue;
        if (view.mine !== true) {
            skipped.push(`view ${name}`);
            continue;
        }
        for (const who of new Set(held.map((row) => String(row.grantee)))) await session(`REVOKE ALL ON ${name} FROM ${who}`);
        for (const row of wanted) await session(`GRANT ${String(row.privilege)} ON ${name} TO ${String(row.grantee)}`);
    }
}

/**
 * A wrapper (or copy) in the compatibility schema for every function in
 * `cora`, recreated when its definition no longer matches. Plain functions
 * with only `IN` arguments are wrapped; everything else — trigger and event
 * trigger functions, `OUT` arguments, procedures — is copied from
 * `pg_get_functiondef`. An extension's own functions, and functions in C or
 * `internal`, are left out: a copy of one needs a superuser, and the
 * extension is reached by its own schema. One this role may not change is
 * named in `skipped`.
 */
async function syncCompatFunctions(session: RawSqlRunner, skipped: string[]): Promise<void> {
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
               p.proargtypes::text AS argtypes,
               md5(pg_get_functiondef(p.oid)) AS digest
        FROM pg_proc p
        WHERE p.pronamespace = to_regnamespace('${CORABASE_SCHEMA}')
          AND p.prokind IN ('f', 'p')
          AND p.prolang NOT IN (SELECT l.oid FROM pg_language l WHERE l.lanname IN ('c', 'internal'))
          AND NOT EXISTS (SELECT 1 FROM pg_depend d
                          WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
        ORDER BY p.proname, p.oid
    `);
    const [creatable] = await session(`SELECT has_schema_privilege('${LEGACY_CORABASE_SCHEMA}', 'CREATE') AS ok`);
    for (const fn of functions) {
        const name = String(fn.name);
        const identity = String(fn.identity);
        const target = `${LEGACY_CORABASE_SCHEMA}.${ident(name)}(${identity})`;
        const kind = fn.kind === "p" ? "PROCEDURE" : "FUNCTION";
        // Recreated only when the function it mirrors changed: the digest of
        // that function's definition rides on the compatibility one's comment.
        const stamp = `${COMPAT_SCHEMA_MARKER} ${String(fn.digest)}`;
        // Matched on the argument TYPES, as Postgres identifies a function:
        // the identity arguments carry parameter names too (`p_queue text`),
        // so a renamed parameter would find no wrapper, and the replace below
        // would then be refused for renaming an input parameter, every boot.
        const [existing] = await session(`
            SELECT true AS present, obj_description(p.oid, 'pg_proc') AS note,
                   pg_get_function_identity_arguments(p.oid) AS identity,
                   p.prokind AS kind,
                   pg_has_role(current_user, p.proowner, 'USAGE') AS mine
            FROM pg_proc p
            WHERE p.pronamespace = to_regnamespace('${LEGACY_CORABASE_SCHEMA}')
              AND p.proname = ${literal(name)}
              AND p.proargtypes = (SELECT s.proargtypes FROM pg_proc s WHERE s.oid = ${Number(fn.oid)})
        `);
        const present = existing?.present === true;
        if (present && existing?.note === stamp) continue;
        if (present ? existing?.mine !== true : creatable?.ok !== true) {
            skipped.push(`function ${target}`);
            continue;
        }
        const modes = (Array.isArray(fn.modes) ? fn.modes : []).map(String);
        const wrappable = fn.kind === "f" && fn.trigger !== true && modes.every((mode) => mode === "i")
            && !/\b(anyelement|anyarray|anynonarray|anyenum|anyrange|anymultirange|anycompatible\w*|internal)\b/i
                .test(`${identity} ${String(fn.result)}`);
        const statement = wrappable ? wrapperFor(fn, name) : await copyOf(session, Number(fn.oid));
        if (!statement) continue;
        // Replaced in place where Postgres allows it, so a policy or view of
        // yours that depends on the wrapper keeps it. A changed result type or
        // a renamed parameter needs a drop, and a drop something depends on is
        // refused: then the old wrapper stays, said once, and the boot goes on.
        // Each try in a savepoint, since this runs inside the move's transaction.
        const renamed = present && String(existing?.identity) !== identity;
        let done = !renamed && await attempt(session, async () => {
            await session(statement);
        });
        if (!done && present) {
            const old = `${existing?.kind === "p" ? "PROCEDURE" : "FUNCTION"} ${LEGACY_CORABASE_SCHEMA}.${ident(name)}(${String(existing?.identity)})`;
            done = await attempt(session, async () => {
                await session(`DROP ${old}`);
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
    await pruneCompatFunctions(session, new Set(functions.map((fn) => `${String(fn.name)}(${String(fn.argtypes)})`)), skipped);
}

/**
 * Drop the wrappers and copies that mirror nothing any more: a compatibility
 * function — told apart by the stamp on its comment — whose `cora` function
 * is gone, takes other argument types now, or is one the sync leaves out (an
 * extension's, a C one). `mirrored` names what the sync mirrors, as
 * `name(argument type oids)`. Dropped `RESTRICT`: one something of yours
 * depends on stays, said once. Inside a transaction only.
 */
async function pruneCompatFunctions(session: RawSqlRunner, mirrored: Set<string>, skipped: string[]): Promise<void> {
    const stale = await session(`
        SELECT w.proname AS name, w.proargtypes::text AS argtypes,
               pg_get_function_identity_arguments(w.oid) AS identity,
               w.prokind AS kind, pg_has_role(current_user, w.proowner, 'USAGE') AS mine
        FROM pg_proc w
        WHERE w.pronamespace = to_regnamespace('${LEGACY_CORABASE_SCHEMA}')
          AND starts_with(COALESCE(obj_description(w.oid, 'pg_proc'), ''), ${literal(`${COMPAT_SCHEMA_MARKER} `)})
          AND NOT EXISTS (SELECT 1 FROM pg_depend d
                          WHERE d.classid = 'pg_proc'::regclass AND d.objid = w.oid AND d.deptype = 'e')
        ORDER BY w.proname, w.oid
    `);
    for (const row of stale) {
        const name = String(row.name);
        if (mirrored.has(`${name}(${String(row.argtypes)})`)) continue;
        const kind = row.kind === "p" ? "PROCEDURE" : "FUNCTION";
        const target = `${LEGACY_CORABASE_SCHEMA}.${ident(name)}(${String(row.identity)})`;
        if (row.mine !== true) {
            skipped.push(`${kind.toLowerCase()} ${target}`);
            continue;
        }
        const dropped = await attempt(session, async () => {
            await session(`DROP ${kind} ${target} RESTRICT`);
        });
        if (!dropped) {
            logger.warn(
                `⚠️ The compatibility ${kind.toLowerCase()} ${target} mirrors nothing in ${CORABASE_SCHEMA} any more, and was kept: ` +
                "something depends on it. Drop what depends on it, or point that elsewhere, and the next boot removes it."
            );
        }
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
 * the stamp moved with it: `cora.schema_meta` holding `auth_schema_version`,
 * which it does wherever the auth tables lived in `rebase` or in `public`. A
 * project whose users table lives in a schema of its own keeps its stamp
 * there, and the boot raises it.
 */
async function stampMoved(session: RawSqlRunner, version: number): Promise<void> {
    const [row] = await session(`SELECT to_regclass('${CORABASE_SCHEMA}.schema_meta') IS NOT NULL AS meta`);
    if (row?.meta !== true) return;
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
    return underLock(session, () => inTransaction(session, async (): Promise<RevertResult> => {
        // Read again under the lock: another process may have reverted (or
        // moved) the database while this one waited for it.
        const again = await readCoraSchemaState(session);
        if (again.state === "legacy") return { reverted: false, reason: `already on "${LEGACY_CORABASE_SCHEMA}"` };
        if (again.state === "fresh") return { reverted: false, reason: "no Corabase schema here" };
        if (again.state === "conflict") throw new CoraSchemaConflictError();
        if (again.compat) {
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
            await session(`DELETE FROM ${LEGACY_CORABASE_SCHEMA}.schema_meta WHERE key IN ('legacy_request_roles', '${COMPAT_VIEWS_KEY}')`);
        }
        return { reverted: true };
    }));
}

const ident = (name: string): string => (/^[a-z_][a-z0-9_$]*$/.test(name) ? name : `"${name.replace(/"/g, "\"\"")}"`);
const literal = (value: string): string => `'${value.replace(/'/g, "''")}'`;
