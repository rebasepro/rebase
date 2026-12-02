import {
    CORABASE_FUNCTION_SCHEMA,
    CORABASE_TABLE_SCHEMA,
    LEGACY_CORABASE_SCHEMA,
    PREVIOUS_CORABASE_TABLE_SCHEMA,
    requalifySchemaReferences
} from "@corabase/types";
import { logger } from "@corabase/server";
import type { RawSqlRunner } from "../security/rls-enforcement";

/**
 * The two in-place moves of Corabase's schemas, and the compatibility names
 * that keep the old ones working.
 *
 * ## The layouts
 *
 * - **0.39 and earlier** — everything in `rebase`.
 * - **0.40 and 0.41** — everything in `cora`, and `rebase` the compatibility
 *   schema (see below).
 * - **now** — the tables in `corabase` ({@link CORABASE_TABLE_SCHEMA}), the
 *   SQL helper functions in `cora` ({@link CORABASE_FUNCTION_SCHEMA}), and a
 *   view per moved table in `cora` so `cora.<table>` still answers.
 *
 * A provisioning boot, `cora db push` and `cora db migrate` take a database of
 * any age to the current layout before anything reads it: the 0.40 move
 * ({@link moveLegacySchema}) where it is still on `rebase`, then the table move
 * ({@link moveTablesToCorabase}). A fresh database gets both schemas directly.
 *
 * ## The 0.40 move: `rebase` → `cora`
 *
 * What a database of each age holds, as {@link readCoraSchemaState} reads it:
 *
 * - **fresh** — neither schema.
 * - **legacy** — `rebase` is Corabase's own schema, `cora` does not exist.
 *   Provisioned by 0.39 or earlier. Renamed here.
 * - **current** — `cora` exists, and `rebase`, if present, is the
 *   compatibility schema: marked by its comment ({@link COMPAT_SCHEMA_COMMENT}).
 * - **conflict** — `cora` exists and so does a `rebase` that is not the
 *   compatibility schema. Something created it after the move (an old
 *   migration file, an older runtime on a fresh database). Never merged
 *   automatically: the boot refuses and names both.
 *
 * `ALTER SCHEMA rebase RENAME TO cora` moves every table, index, sequence,
 * trigger and function at once and keeps their OIDs. Postgres stores a
 * policy, a view, a column default and a trigger by the OIDs of what they
 * reference, so every one of them follows: a policy compiled as
 * `rebase.uid() IS NULL` reads back as `cora.uid() IS NULL` with nothing
 * rewritten. What does NOT follow is SQL kept as text: a `LANGUAGE sql` or
 * plpgsql function body written as a string literal is parsed when it runs.
 * That, the SQL users keep in files and migrations, and processes of the
 * previous release still serving during a rolling deploy are what the
 * compatibility schema is for.
 *
 * ## The table move: `cora` → `corabase`
 *
 * Every table, partition, foreign table, view, materialized view, sequence of
 * its own and type (enum, domain, range, composite) in `cora` moves to
 * `corabase` with `ALTER … SET SCHEMA`, by OID: policies, triggers, foreign
 * keys, column defaults, indexes and the sequences a column owns follow. The
 * functions stay in `cora`. Their bodies are text, so each one that names a
 * moved object as `cora.<name>` — in `cora` or in any schema of yours, where
 * this role owns it — is re-created with `corabase.<name>` in its place
 * ({@link requalifySchemaReferences}, on the catalogue's own names, so
 * `cora.uid()` is never touched). Every moved relation gets a view `cora.<name>`
 * over it ({@link TABLE_COMPAT_MARKER}), so SQL that still names it — a
 * process of the previous release mid-rollout, a psql script, a function this
 * role could not rewrite — keeps reading and writing. The stamp in
 * `corabase.schema_meta` rises from 3 to 4 in the same transaction, which a
 * runtime of 0.41 or earlier reads through `cora.schema_meta` (one of those
 * views, kept on every database) and refuses.
 *
 * ## The compatibility names
 *
 * `rebase` (the 0.40 compatibility schema) holds:
 *
 * - a wrapper for every function in `cora` with plain `IN` arguments
 *   (`rebase.uid()` is `SELECT cora.uid()`, an inlinable SQL function, so a
 *   policy calling it plans exactly as one calling `cora.uid()`), and a copy
 *   of every other function — trigger functions above all, which cannot
 *   delegate. Kept in step on every boot ({@link syncCompatSchema}), with the
 *   EXECUTE grants of the function it mirrors;
 * - a view `rebase.schema_meta` over `corabase.schema_meta`, always: how a
 *   runtime of 0.39 or earlier reads the auth schema stamp and refuses;
 * - at the 0.40 rename only, a view over every other table that moved, so a
 *   process of the previous release still running keeps reading and writing
 *   `rebase.users`. Those views follow the tables to `corabase` by OID.
 *
 * `cora` holds, besides the functions, a view per relation the table move
 * moved (recorded under {@link TABLE_COMPAT_VIEWS_KEY}), and `cora.schema_meta`
 * on every database. Each is marked by its comment.
 *
 * Every view is `security_invoker` from PostgreSQL 15, so the table's own
 * policies and grants decide; before 15 a view would run with its owner's
 * rights, so those views get no grant beyond their owner's. A view is
 * auto-updatable (one table, `SELECT *`), so INSERT, UPDATE, DELETE,
 * `ON CONFLICT`, `RETURNING` and `FOR UPDATE` go through to the table, and its
 * triggers fire. DDL does not: `ALTER TABLE cora.users` is refused, since
 * `cora.users` is a view.
 *
 * Functions an extension owns, and functions in C or `internal`, are neither
 * wrapped nor copied nor rewritten. Everything in a compatibility name belongs
 * to whoever owns what it mirrors, not to whoever ran the move. What the
 * running role may not change is skipped, named in one warning.
 *
 * The moves, the sync and the reverts take one session-level advisory lock
 * before their transaction begins, never inside it: a transaction already
 * open when another process commits a move still resolves the old names from
 * its cached catalogue, and would try the move again.
 *
 * The compatibility names are removed by a later release.
 */

/** What the compatibility schema's comment starts with; how it is told apart from a schema of Corabase's own. */
export const COMPAT_SCHEMA_MARKER = "corabase:compat";

/** The comment on the compatibility schema. */
export const COMPAT_SCHEMA_COMMENT =
    `${COMPAT_SCHEMA_MARKER} — the names Corabase used before 0.40, kept working: wrappers over the ${CORABASE_FUNCTION_SCHEMA} ` +
    `schema's functions and views over the ${CORABASE_TABLE_SCHEMA} schema's tables. Safe to drop once nothing calls them. ` +
    "See https://corabase.dev/docs/upgrading/0-40/";

/** What the comment on a view `cora.<table>` starts with: how it is told apart from anything else in `cora`. */
export const TABLE_COMPAT_MARKER = "corabase:compat-table";

/** The comment on a view `cora.<table>`. */
const TABLE_COMPAT_COMMENT =
    `${TABLE_COMPAT_MARKER} — the table is ${CORABASE_TABLE_SCHEMA}.<name>; this view keeps ${PREVIOUS_CORABASE_TABLE_SCHEMA}.<name> ` +
    "reading and writing for SQL that still names it, and goes in a later release. " +
    "See https://corabase.dev/docs/upgrading/0-41-to-next/";

/** The advisory lock the moves, the sync and the reverts take. */
const LOCK_KEY = "hashtext('corabase_schema_rename')";

/** The `schema_meta` key listing the tables that got a `rebase.<table>` view at the 0.40 rename (a JSON array of names). */
export const COMPAT_VIEWS_KEY = "compat_views";

/** The `schema_meta` key listing the relations that got a `cora.<name>` view at the table move (a JSON array of names). */
export const TABLE_COMPAT_VIEWS_KEY = "table_compat_views";

/**
 * How long the table move waits for one table's lock before it gives up and
 * changes nothing. The move itself is catalogue work, done in well under a
 * second; what it can wait on is a long transaction somewhere else.
 */
const MOVE_LOCK_TIMEOUT = "15s";

/** The auth schema stamp that says "the schema is `cora`" (0.40). */
const CORA_SCHEMA_STAMP = 3;
/** The auth schema stamp that says "the tables are in `corabase`". */
const TABLE_SCHEMA_STAMP = 4;

/**
 * Run `work` holding {@link LOCK_KEY} for the session. Taken BEFORE the
 * transaction `work` opens: Postgres takes in another session's catalogue
 * changes when a transaction starts, so a transaction begun before another
 * process committed a move and then made to wait for the lock would still see
 * the old layout — and move it again.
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
        "⚠️ Corabase's compatibility names were not fully brought in step with the " +
        `"${CORABASE_TABLE_SCHEMA}" and "${CORABASE_FUNCTION_SCHEMA}" schemas: ` +
        `this database role may not change ${skipped.join(", ")}. What is there keeps working as it was. Run ` +
        "`cora db schema-rename` once as their owner or a superuser: it gives them to the owners of what they mirror, " +
        "and later boots keep them in step."
    );
}

// ─── Where things are ──────────────────────────────────────────────────

/**
 * The schema `schema_meta` is in right now: `corabase` once the tables moved,
 * `cora` on a 0.40 or 0.41 layout (between the two halves of a move from
 * 0.39 too), or none.
 */
async function metaSchemaOf(session: RawSqlRunner): Promise<string | undefined> {
    const [row] = await session(`
        SELECT n.nspname AS schema
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relname = 'schema_meta' AND c.relkind IN ('r', 'p')
          AND n.nspname IN ('${CORABASE_TABLE_SCHEMA}', '${PREVIOUS_CORABASE_TABLE_SCHEMA}')
        ORDER BY n.nspname = '${CORABASE_TABLE_SCHEMA}' DESC
        LIMIT 1
    `);
    return typeof row?.schema === "string" ? row.schema : undefined;
}

export type CoraSchemaState = "fresh" | "legacy" | "current" | "conflict";

export interface CoraSchemaFacts {
    state: CoraSchemaState;
    /** Whether `rebase` exists and is the compatibility schema. */
    compat: boolean;
}

/** One catalogue read: which of `cora` and `rebase` exist, and what `rebase` is. */
export async function readCoraSchemaState(run: RawSqlRunner): Promise<CoraSchemaFacts> {
    const [row] = await run(`
        SELECT to_regnamespace('${CORABASE_FUNCTION_SCHEMA}') IS NOT NULL AS cora,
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

/** Thrown when the database holds both `cora` and `rebase`, and neither is the compatibility one. */
export class CoraSchemaConflictError extends Error {
    constructor() {
        super(
            `This database has a "${CORABASE_FUNCTION_SCHEMA}" schema and a "${LEGACY_CORABASE_SCHEMA}" schema, and the ` +
            `"${LEGACY_CORABASE_SCHEMA}" one is not the compatibility schema Corabase makes when it moves a database ` +
            `off "${LEGACY_CORABASE_SCHEMA}" (0.40). Something created it afterwards — a migration file written by an older ` +
            "release, or an older runtime booted against a new database. Corabase does not merge two schemas on its own.\n\n" +
            `Compare them, move anything you need from "${LEGACY_CORABASE_SCHEMA}" into "${CORABASE_TABLE_SCHEMA}" (tables) or ` +
            `"${CORABASE_FUNCTION_SCHEMA}" (functions), then drop "${LEGACY_CORABASE_SCHEMA}" (or rename it out of the way) and ` +
            "restart. The next boot rebuilds the compatibility schema."
        );
        this.name = "CoraSchemaConflictError";
    }
}

/** Thrown by a boot that may not change the database, against one that still has to be moved. */
export class LegacySchemaNotMovedError extends Error {
    constructor() {
        super(
            `This database still has the pre-0.40 "${LEGACY_CORABASE_SCHEMA}" schema, and this process does not ` +
            "provision the schema, so it was not moved. Let a provisioning process do it " +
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
            `"${rights.connection}" cannot move it: ${missing}. Nothing was changed.\n\n` +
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
 * privileges and for CREATE on the database (which the table move after it
 * asks for too, to create `corabase`). No-op when there is no `rebase` schema.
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
 * Move a legacy database from `rebase` to `cora`, and build the compatibility
 * schema; a no-op on any other state. Runs on ONE connection, in one
 * transaction under an advisory lock, so two processes booting at once rename
 * once and a failure leaves the database as it was. The tables move on to
 * `corabase` afterwards ({@link moveTablesToCorabase}).
 *
 * @param session a runner bound to a single connection (not a pool).
 */
export async function moveLegacySchema(session: RawSqlRunner): Promise<MoveResult> {
    const before = await readCoraSchemaState(session);
    if (before.state === "conflict") throw new CoraSchemaConflictError();
    if (before.state !== "legacy") return { renamed: false, views: [] };

    const skipped: string[] = [];
    const views = await underLock(session, () => inTransaction(session, async () => {
        const facts = await readCoraSchemaState(session);
        if (facts.state === "conflict") throw new CoraSchemaConflictError();
        if (facts.state !== "legacy") return null;
        await session(`ALTER SCHEMA ${LEGACY_CORABASE_SCHEMA} RENAME TO ${CORABASE_FUNCTION_SCHEMA}`);
        await createCompatSchema(session);
        const made = await createCompatViews(session, REBASE_VIEWS, PREVIOUS_CORABASE_TABLE_SCHEMA, { allTables: true }, skipped);
        await recordViews(session, REBASE_VIEWS, made);
        await raiseStamp(session, CORA_SCHEMA_STAMP);
        await syncCompatFunctions(session, skipped);
        await alignCompatOwners(session);
        await grantOwnerUsage(session, skipped);
        return made;
    }));
    warnSkipped(skipped);
    if (views === null) return { renamed: false, views: [] };
    logger.info(
        `Moved the "${LEGACY_CORABASE_SCHEMA}" schema to "${CORABASE_FUNCTION_SCHEMA}" (0.40). The old names keep working ` +
        `through the "${LEGACY_CORABASE_SCHEMA}" compatibility schema: ${views.length} view(s) and a wrapper per function.`
    );
    return { renamed: true, views };
}

// ─── The table move: `cora` → `corabase` ──────────────────────────────────

/** One object the table move moves (or the revert moves back). */
export interface MovableObject {
    /** `TABLE`, `VIEW`, `MATERIALIZED VIEW`, `FOREIGN TABLE`, `SEQUENCE`, `TYPE` or `DOMAIN`: the `ALTER` it takes. */
    kind: "TABLE" | "VIEW" | "MATERIALIZED VIEW" | "FOREIGN TABLE" | "SEQUENCE" | "TYPE" | "DOMAIN";
    name: string;
    owner: string;
    /** Whether this connection holds the owner's privileges, which `SET SCHEMA` asks for. */
    mine: boolean;
    /** Whether it gets a compatibility view where it was (every relation but a sequence). */
    viewed: boolean;
}

/** What {@link readTableSchemaState} found. */
export interface TableSchemaFacts {
    /**
     * - `none` — no `cora` schema: a fresh database, or one still on `rebase`.
     * - `moved` — `cora` holds nothing to move: functions and compatibility views.
     * - `pending` — `cora` holds tables (a 0.40 or 0.41 layout), which the table move moves.
     */
    state: "none" | "moved" | "pending";
    /** What is to move, when `pending`. */
    movable: MovableObject[];
    /** Names that are to move and that `corabase` already has, with whether the one in `cora` is an empty table. */
    conflicts: Array<{ name: string; emptyTable: boolean }>;
    /** Whether `corabase` exists. */
    target: boolean;
}

/**
 * The objects in `from` that a move to `to` takes: relations (a sequence only
 * when no column of a table there owns it — those go with their table), and
 * enum, domain, range and standalone composite types. An extension's objects
 * and the compatibility views stay.
 */
async function readMovable(session: RawSqlRunner, from: string): Promise<MovableObject[]> {
    const relations = await session(`
        SELECT c.relname AS name, c.relkind AS kind, pg_get_userbyid(c.relowner) AS owner,
               pg_has_role(current_user, c.relowner, 'USAGE') AS mine
        FROM pg_class c
        WHERE c.relnamespace = to_regnamespace('${from}')
          AND c.relkind IN ('r', 'p', 'f', 'v', 'm', 'S')
          AND NOT EXISTS (SELECT 1 FROM pg_depend d
                          WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
          AND NOT (c.relkind = 'S' AND EXISTS (
                SELECT 1 FROM pg_depend d JOIN pg_class t ON t.oid = d.refobjid
                WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.refclassid = 'pg_class'::regclass
                  AND d.deptype IN ('a', 'i') AND t.relnamespace = c.relnamespace))
          AND NOT (c.relkind = 'v' AND starts_with(COALESCE(obj_description(c.oid, 'pg_class'), ''), '${TABLE_COMPAT_MARKER}'))
        ORDER BY c.relname
    `);
    const types = await session(`
        SELECT t.typname AS name, t.typtype AS kind, pg_get_userbyid(t.typowner) AS owner,
               pg_has_role(current_user, t.typowner, 'USAGE') AS mine
        FROM pg_type t
        WHERE t.typnamespace = to_regnamespace('${from}')
          AND (t.typtype IN ('e', 'd', 'r')
               OR (t.typtype = 'c' AND (SELECT r.relkind FROM pg_class r WHERE r.oid = t.typrelid) = 'c'))
          AND NOT EXISTS (SELECT 1 FROM pg_depend d
                          WHERE d.classid = 'pg_type'::regclass AND d.objid = t.oid AND d.deptype = 'e')
        ORDER BY t.typname
    `);
    const relationKind: Record<string, MovableObject["kind"]> = {
        r: "TABLE", p: "TABLE", f: "FOREIGN TABLE", v: "VIEW", m: "MATERIALIZED VIEW", S: "SEQUENCE"
    };
    return [
        ...relations.map((row): MovableObject => {
            const kind = relationKind[String(row.kind)] ?? "TABLE";
            return { kind, name: String(row.name), owner: String(row.owner), mine: row.mine === true, viewed: kind !== "SEQUENCE" };
        }),
        ...types.map((row): MovableObject => ({
            kind: row.kind === "d" ? "DOMAIN" : "TYPE",
            name: String(row.name),
            owner: String(row.owner),
            mine: row.mine === true,
            viewed: false
        }))
    ];
}

/** The names among `movable` that `to` already holds (a relation or a type), and whether the one moving is an empty table. */
async function readConflicts(session: RawSqlRunner, movable: MovableObject[], from: string, to: string): Promise<TableSchemaFacts["conflicts"]> {
    if (movable.length === 0) return [];
    const names = movable.map((object) => literal(object.name)).join(", ");
    const taken = await session(`
        SELECT relname AS name FROM pg_class WHERE relnamespace = to_regnamespace('${to}') AND relname IN (${names})
        UNION
        SELECT typname FROM pg_type WHERE typnamespace = to_regnamespace('${to}') AND typname IN (${names})
    `);
    const conflicts: TableSchemaFacts["conflicts"] = [];
    for (const row of taken) {
        const name = String(row.name);
        const object = movable.find((o) => o.name === name);
        let emptyTable = false;
        if (object?.kind === "TABLE") {
            const [rows] = await session(`SELECT NOT EXISTS (SELECT 1 FROM ${from}.${ident(name)}) AS empty`);
            emptyTable = rows?.empty === true;
        }
        conflicts.push({ name, emptyTable });
    }
    return conflicts;
}

/** Where the table move stands. One read of the catalogue (and of a conflicting table, when there is one). */
export async function readTableSchemaState(session: RawSqlRunner): Promise<TableSchemaFacts> {
    const [row] = await session(`
        SELECT to_regnamespace('${PREVIOUS_CORABASE_TABLE_SCHEMA}') IS NOT NULL AS cora,
               to_regnamespace('${CORABASE_TABLE_SCHEMA}') IS NOT NULL AS corabase
    `);
    const target = row?.corabase === true;
    if (row?.cora !== true) return { state: "none", movable: [], conflicts: [], target };
    const movable = await readMovable(session, PREVIOUS_CORABASE_TABLE_SCHEMA);
    if (movable.length === 0) return { state: "moved", movable, conflicts: [], target };
    const conflicts = target ? await readConflicts(session, movable, PREVIOUS_CORABASE_TABLE_SCHEMA, CORABASE_TABLE_SCHEMA) : [];
    return { state: "pending", movable, conflicts, target };
}

/**
 * Thrown when a table to move from `cora` has a namesake in `corabase` that is
 * not an empty table something could have created twice. Nothing is changed.
 */
export class TableSchemaConflictError extends Error {
    readonly names: string[];

    constructor(names: string[]) {
        super(
            `This database has ${names.map((name) => `"${PREVIOUS_CORABASE_TABLE_SCHEMA}"."${name}"`).join(", ")} and ` +
            `the same name${names.length === 1 ? "" : "s"} in "${CORABASE_TABLE_SCHEMA}", where Corabase's tables live now. ` +
            "Corabase does not merge two tables on its own, and nothing was changed.\n\n" +
            `Compare them, move the rows you need into "${CORABASE_TABLE_SCHEMA}", then drop the "${PREVIOUS_CORABASE_TABLE_SCHEMA}" ` +
            "one and restart: the next boot moves the rest and puts a view in its place. " +
            "See https://corabase.dev/docs/upgrading/0-41-to-next/"
        );
        this.name = "TableSchemaConflictError";
        this.names = names;
    }
}

/** Thrown by a boot that may not change the database, against one whose tables are still in `cora`. */
export class TablesNotMovedError extends Error {
    constructor() {
        super(
            `This database still keeps Corabase's tables in the "${PREVIOUS_CORABASE_TABLE_SCHEMA}" schema (0.40 and 0.41), and ` +
            `this process does not provision the schema, so they were not moved to "${CORABASE_TABLE_SCHEMA}". Let a ` +
            "provisioning process do it (a boot with provisioning on, `cora db push` or `cora db migrate`), or run it on its own:\n\n" +
            "  cora db schema-rename\n\n" +
            "See https://corabase.dev/docs/upgrading/0-41-to-next/"
        );
        this.name = "TablesNotMovedError";
    }
}

/**
 * Thrown, before anything is changed, when this connection may not move the
 * tables: `corabase` does not exist and it may not create schemas in the
 * database, or another role owns something that has to move. Carries the SQL
 * an operator with those rights runs instead ({@link sql}).
 */
export class TableMoveRightsError extends Error {
    readonly sql: string;

    constructor(connection: string, missing: string[], sql: string) {
        super(
            `This database still keeps Corabase's tables in the "${PREVIOUS_CORABASE_TABLE_SCHEMA}" schema, and the connection ` +
            `role "${connection}" cannot move them to "${CORABASE_TABLE_SCHEMA}": ${missing.join("; ")}. Nothing was changed.\n\n` +
            "An owner moves them once: run\n\n  cora db schema-rename --database-url <a connection string for the owner>\n\n" +
            "or boot once with that connection string, or run this SQL as the owner (or a superuser):\n\n" +
            `${sql}\n\n` +
            `Then "${connection}" boots as it is: the next boot builds the compatibility views. ` +
            "See https://corabase.dev/docs/upgrading/0-41-to-next/"
        );
        this.name = "TableMoveRightsError";
        this.sql = sql;
    }
}

/**
 * The statements that move `facts.movable` from `from` to `to`: the schema
 * (owned by the owner of `from`, with its grants), each `SET SCHEMA`, and a
 * namesake in `to` that is an empty table dropped first. What
 * {@link TableMoveRightsError} prints, and what the move runs.
 */
async function planMove(session: RawSqlRunner, movable: MovableObject[], conflicts: TableSchemaFacts["conflicts"], from: string, to: string): Promise<string[]> {
    const statements: string[] = [];
    const [schema] = await session(`
        SELECT to_regnamespace('${to}') IS NOT NULL AS present,
               (SELECT quote_ident(pg_get_userbyid(nspowner)) FROM pg_namespace WHERE nspname = '${from}') AS owner
    `);
    if (schema?.present !== true) {
        statements.push(`CREATE SCHEMA ${to}${schema?.owner ? ` AUTHORIZATION ${String(schema.owner)}` : ""}`);
        const grants = await session(`
            SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(r.rolname) END AS grantee, a.privilege_type AS privilege
            FROM pg_namespace n
            CROSS JOIN LATERAL aclexplode(n.nspacl) a
            LEFT JOIN pg_roles r ON r.oid = a.grantee
            WHERE n.nspname = '${from}' AND a.grantee <> n.nspowner
            ORDER BY 1, 2
        `);
        for (const row of grants) statements.push(`GRANT ${String(row.privilege)} ON SCHEMA ${to} TO ${String(row.grantee)}`);
    }
    for (const conflict of conflicts) {
        if (conflict.emptyTable) statements.push(`DROP TABLE ${from}.${ident(conflict.name)} RESTRICT`);
    }
    for (const object of movable) {
        if (conflicts.some((c) => c.name === object.name)) continue;
        statements.push(`ALTER ${object.kind} ${from}.${ident(object.name)} SET SCHEMA ${to}`);
    }
    return statements;
}

/** One function whose body names moved objects through their old schema, and its definition with them requalified. */
interface FunctionRewrite {
    signature: string;
    definition: string;
    mine: boolean;
}

/**
 * Every SQL or plpgsql function or procedure, in any schema of the database,
 * whose body names one of `names` as `<from>.<name>`, with its definition
 * requalified to `<to>.<name>`. A body written `BEGIN ATOMIC` is stored parsed
 * and follows by OID, so it is not text and not here; neither is an
 * extension's function.
 */
async function planFunctionRewrites(session: RawSqlRunner, names: ReadonlySet<string>, from: string, to: string): Promise<FunctionRewrite[]> {
    if (names.size === 0) return [];
    const functions = await session(`
        SELECT p.oid::regprocedure::text AS signature, pg_get_functiondef(p.oid) AS def,
               pg_has_role(current_user, p.proowner, 'USAGE') AS mine
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE p.prokind IN ('f', 'p')
          AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_%'
          AND p.prolang IN (SELECT l.oid FROM pg_language l WHERE l.lanname IN ('sql', 'plpgsql'))
          AND p.prosrc ~* ${literal(`(^|[^a-z0-9_$."])"?${from}"?\\s*\\.`)}
          AND NOT EXISTS (SELECT 1 FROM pg_depend d
                          WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
        ORDER BY 1
    `);
    const rewrites: FunctionRewrite[] = [];
    for (const fn of functions) {
        const def = String(fn.def ?? "");
        const definition = requalifySchemaReferences(def, from, to, names);
        if (definition !== def) rewrites.push({ signature: String(fn.signature), definition, mine: fn.mine === true });
    }
    return rewrites;
}

/**
 * Refuse, before anything is changed, a connection that could not move the
 * tables, naming what it lacks and the SQL that would do it. A no-op when
 * nothing is to move.
 */
export async function assertTablesMovable(session: RawSqlRunner): Promise<void> {
    const facts = await readTableSchemaState(session);
    if (facts.state !== "pending") return;
    const real = facts.conflicts.filter((c) => !c.emptyTable).map((c) => c.name);
    if (real.length > 0) throw new TableSchemaConflictError(real);
    const [rights] = await session(`
        SELECT current_user AS connection, current_database() AS database,
               CASE WHEN to_regnamespace('${CORABASE_TABLE_SCHEMA}') IS NULL
                    THEN has_database_privilege(current_database(), 'CREATE')
                    ELSE has_schema_privilege('${CORABASE_TABLE_SCHEMA}', 'CREATE') END AS may_create,
               has_schema_privilege('${PREVIOUS_CORABASE_TABLE_SCHEMA}', 'CREATE') AS may_view
    `);
    const missing: string[] = [];
    if (rights?.may_create !== true) {
        missing.push(facts.target
            ? `it may not create in the "${CORABASE_TABLE_SCHEMA}" schema`
            : `it may not create schemas in database "${String(rights?.database)}"`);
    }
    if (rights?.may_view !== true) missing.push(`it may not create in the "${PREVIOUS_CORABASE_TABLE_SCHEMA}" schema, where the views go`);
    const foreign = facts.movable.filter((object) => !object.mine);
    if (foreign.length > 0) {
        missing.push(`it does not own ${foreign.slice(0, 8).map((o) => `${o.kind.toLowerCase()} "${o.name}" (${o.owner})`).join(", ")}` +
            (foreign.length > 8 ? ` and ${foreign.length - 8} more` : ""));
    }
    if (missing.length === 0) return;
    const statements = await planMove(session, facts.movable, facts.conflicts, PREVIOUS_CORABASE_TABLE_SCHEMA, CORABASE_TABLE_SCHEMA);
    const moved = new Set(facts.movable.map((o) => o.name));
    const rewrites = await planFunctionRewrites(session, moved, PREVIOUS_CORABASE_TABLE_SCHEMA, CORABASE_TABLE_SCHEMA);
    const stamp = `UPDATE ${CORABASE_TABLE_SCHEMA}.schema_meta SET value = '${TABLE_SCHEMA_STAMP}', updated_at = now() ` +
        `WHERE key = 'auth_schema_version' AND value = '${TABLE_SCHEMA_STAMP - 1}'`;
    // The views are the next boot's to build, from this record, with the
    // owners and grants the sync gives them.
    const viewed = literal(JSON.stringify(facts.movable.filter((o) => o.viewed).map((o) => o.name)));
    const record = `INSERT INTO ${CORABASE_TABLE_SCHEMA}.schema_meta (key, value) VALUES ('${TABLE_COMPAT_VIEWS_KEY}', ${viewed}) ` +
        "ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()";
    const sql = [
        "BEGIN;",
        ...statements.map((s) => `${s};`),
        ...rewrites.map((r) => `${r.definition.trim()};`),
        ...(moved.has("schema_meta") ? [`${stamp};`, `${record};`] : []),
        "COMMIT;"
    ].join("\n");
    throw new TableMoveRightsError(String(rights?.connection), missing, sql);
}

/** What {@link moveTablesToCorabase} did. */
export interface TableMoveResult {
    /** Whether this call moved anything. */
    moved: boolean;
    /** The objects it moved, by name. */
    objects: string[];
    /** The views it left in `cora`, `cora.<name>`. */
    views: string[];
    /** The functions whose bodies it rewrote, by signature. */
    rewritten: string[];
}

/**
 * Move every table and other data object from `cora` to `corabase`, rewrite
 * the function bodies that name them, leave a view `cora.<name>` per moved
 * relation and raise the stamp — a no-op when `cora` has nothing to move. One
 * transaction under the advisory lock: two processes booting at once move once,
 * and a failure changes nothing. Run {@link assertTablesMovable} first for the
 * refusal that names what is missing.
 *
 * Resumable by construction: whatever `cora` still holds that is not a
 * function or a compatibility view moves on the next call, so a table a
 * process of the previous release created there afterwards follows. An empty
 * table of the same name already in `corabase` (each release made it, lazily,
 * on its side of a rollout) is dropped from `cora` instead.
 *
 * @param session a runner bound to a single connection (not a pool).
 */
export async function moveTablesToCorabase(session: RawSqlRunner): Promise<TableMoveResult> {
    const none: TableMoveResult = { moved: false, objects: [], views: [], rewritten: [] };
    const before = await readTableSchemaState(session);
    if (before.state !== "pending") return none;

    const skipped: string[] = [];
    const notRewritten: string[] = [];
    const result = await underLock(session, () => inTransaction(session, async (): Promise<TableMoveResult | null> => {
        const facts = await readTableSchemaState(session);
        if (facts.state !== "pending") return null;
        const real = facts.conflicts.filter((c) => !c.emptyTable).map((c) => c.name);
        if (real.length > 0) throw new TableSchemaConflictError(real);
        // `SET SCHEMA` takes each table's ACCESS EXCLUSIVE lock, and every
        // query that arrives meanwhile queues behind the request. Bounded, so
        // a long transaction of another process fails this boot (which the
        // next one retries) rather than stalling the database behind it.
        await session(`SET LOCAL lock_timeout = '${MOVE_LOCK_TIMEOUT}'`);

        const moved = new Set(facts.movable.map((o) => o.name));
        // Planned before anything moves: the definitions are read while the
        // objects they name are where the text says.
        const rewrites = await planFunctionRewrites(session, moved, PREVIOUS_CORABASE_TABLE_SCHEMA, CORABASE_TABLE_SCHEMA);
        for (const statement of await planMove(session, facts.movable, facts.conflicts, PREVIOUS_CORABASE_TABLE_SCHEMA, CORABASE_TABLE_SCHEMA)) {
            await session(statement);
        }
        const rewritten: string[] = [];
        for (const rewrite of rewrites) {
            if (!rewrite.mine) {
                notRewritten.push(rewrite.signature);
                continue;
            }
            const done = await attempt(session, async () => {
                await session(rewrite.definition);
            });
            if (done) rewritten.push(rewrite.signature);
            else notRewritten.push(rewrite.signature);
        }
        const viewed = facts.movable.filter((o) => o.viewed).map((o) => o.name);
        const views = await createCompatViews(session, CORA_VIEWS, CORABASE_TABLE_SCHEMA, { allTables: true, names: viewed }, skipped);
        const recorded = await readRecordedViews(session, CORA_VIEWS);
        await recordViews(session, CORA_VIEWS, [...new Set([...recorded, ...views.map((v) => v.slice(CORA_VIEWS.schema.length + 1))])].map((n) => `${CORA_VIEWS.schema}.${n}`));
        await raiseStamp(session, TABLE_SCHEMA_STAMP);
        await alignCompatOwners(session);
        return { moved: true, objects: [...moved], views, rewritten };
    }));
    warnSkipped(skipped);
    if (notRewritten.length > 0) {
        logger.warn(
            `⚠️ ${notRewritten.length} function(s) still name Corabase's tables as "${PREVIOUS_CORABASE_TABLE_SCHEMA}.<table>", ` +
            `and this database role may not re-create them with "${CORABASE_TABLE_SCHEMA}.<table>": ${notRewritten.join(", ")}. ` +
            `They keep working through the "${PREVIOUS_CORABASE_TABLE_SCHEMA}" compatibility views until a later release removes those; ` +
            `point them at "${CORABASE_TABLE_SCHEMA}" before then.`
        );
    }
    if (result === null) return none;
    logger.info(
        `Moved ${result.objects.length} table(s) and other data objects from "${PREVIOUS_CORABASE_TABLE_SCHEMA}" to ` +
        `"${CORABASE_TABLE_SCHEMA}"; the SQL functions stay in "${CORABASE_FUNCTION_SCHEMA}". ${result.rewritten.length} ` +
        `function bod${result.rewritten.length === 1 ? "y" : "ies"} rewritten, and ${result.views.length} view(s) keep ` +
        `"${PREVIOUS_CORABASE_TABLE_SCHEMA}.<table>" working.`
    );
    return result;
}

// ─── Keeping the compatibility names in step ──────────────────────────────

/** A set of compatibility views over `corabase`'s relations: where it lives, where its list is recorded, how its views are told apart. */
interface ViewSet {
    schema: string;
    recordKey: string;
    /** The comment each view carries; absent where the whole schema is the compatibility one (`rebase`). */
    marker?: { prefix: string; comment: string };
}

const REBASE_VIEWS: ViewSet = { schema: LEGACY_CORABASE_SCHEMA, recordKey: COMPAT_VIEWS_KEY };
const CORA_VIEWS: ViewSet = {
    schema: PREVIOUS_CORABASE_TABLE_SCHEMA,
    recordKey: TABLE_COMPAT_VIEWS_KEY,
    marker: { prefix: TABLE_COMPAT_MARKER, comment: TABLE_COMPAT_COMMENT }
};

/** SQL: whether view `v` (a `pg_class` alias) belongs to `set`. */
function inViewSet(set: ViewSet, v: string): string {
    const base = `${v}.relnamespace = to_regnamespace('${set.schema}') AND ${v}.relkind = 'v'`;
    if (!set.marker) {
        return `${base} AND starts_with(COALESCE(obj_description(to_regnamespace('${set.schema}'), 'pg_namespace'), ''), '${COMPAT_SCHEMA_MARKER}')`;
    }
    return `${base} AND starts_with(COALESCE(obj_description(${v}.oid, 'pg_class'), ''), '${set.marker.prefix}')`;
}

/**
 * Keep the compatibility names in step: the `rebase` schema (created when
 * missing) with its `schema_meta` view and a wrapper or copy for every
 * function `cora` holds, and in `cora` the `schema_meta` view and the views
 * the table move recorded. Cheap when nothing changed. Run once provisioning
 * has created the tables and the RLS helpers.
 *
 * Says once, on each call, which objects of yours still reach a table through a
 * `cora.<table>` view: the ones a later release's removal of those views breaks.
 *
 * @param session a runner bound to a single connection (not a pool).
 */
export async function syncCompatSchema(session: RawSqlRunner): Promise<void> {
    const facts = await readCoraSchemaState(session);
    if (facts.state === "conflict") throw new CoraSchemaConflictError();
    if (facts.state === "legacy" || facts.state === "fresh") return;
    const tables = await readTableSchemaState(session);
    // Not moved yet: a process that does not provision against a 0.41 layout,
    // which refuses before it gets here. Nothing in step to keep.
    if (tables.state === "pending") return;
    const skipped: string[] = [];
    let dependents: string[] = [];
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
        } else {
            await createCompatViews(session, REBASE_VIEWS, CORABASE_TABLE_SCHEMA, { allTables: false }, skipped);
            await restoreRecordedViews(session, REBASE_VIEWS, skipped);
            await syncCompatViewGrants(session, REBASE_VIEWS, skipped);
            await syncCompatFunctions(session, skipped);
            await grantOwnerUsage(session, skipped);
        }
        await createCompatViews(session, CORA_VIEWS, CORABASE_TABLE_SCHEMA, { allTables: false }, skipped);
        await restoreRecordedViews(session, CORA_VIEWS, skipped);
        await syncCompatViewGrants(session, CORA_VIEWS, skipped);
        await alignCompatOwners(session);
        dependents = await readTableCompatDependents(session);
    }));
    warnSkipped(skipped);
    if (dependents.length > 0) {
        logger.warn(
            `⚠️ Deprecated: ${dependents.join(", ")} still reach${dependents.length === 1 ? "es" : ""} Corabase's tables through the ` +
            `"${PREVIOUS_CORABASE_TABLE_SCHEMA}.<table>" compatibility views. The tables are in "${CORABASE_TABLE_SCHEMA}"; a later ` +
            `release removes those views. Re-create each to name "${CORABASE_TABLE_SCHEMA}.<table>" ` +
            "(see https://corabase.dev/docs/upgrading/0-41-to-next/)."
        );
    }
}

/**
 * Objects of the database's own that depend on a `cora.<table>` view: views,
 * materialized views, policies, rules and `BEGIN ATOMIC` functions bound to
 * it by OID. What the removal
 * of those views would break, named for the deprecation warning.
 */
async function readTableCompatDependents(session: RawSqlRunner): Promise<string[]> {
    const rows = await session(`
        SELECT DISTINCT
               CASE WHEN d.classid = 'pg_rewrite'::regclass
                    THEN (SELECT 'view ' || quote_ident(n.nspname) || '.' || quote_ident(c.relname)
                          FROM pg_rewrite r JOIN pg_class c ON c.oid = r.ev_class JOIN pg_namespace n ON n.oid = c.relnamespace
                          WHERE r.oid = d.objid AND c.oid <> v.oid)
                    WHEN d.classid = 'pg_policy'::regclass
                    THEN (SELECT 'policy ' || quote_ident(p.polname) || ' on ' || p.polrelid::regclass::text
                          FROM pg_policy p WHERE p.oid = d.objid)
                    WHEN d.classid = 'pg_proc'::regclass
                    THEN 'function ' || d.objid::regprocedure::text
               END AS object
        FROM pg_class v
        JOIN pg_depend d ON d.refclassid = 'pg_class'::regclass AND d.refobjid = v.oid
        WHERE ${inViewSet(CORA_VIEWS, "v")} AND d.deptype = 'n'
    `);
    return rows.map((row) => row.object).filter((object): object is string => typeof object === "string").sort();
}

async function createCompatSchema(session: RawSqlRunner): Promise<void> {
    // Owned by the owner of `cora`, not by whoever runs this, where this role
    // holds that owner's privileges: otherwise a move run as an admin leaves a
    // schema the app role cannot keep in step.
    const [cora] = await session(`
        SELECT quote_ident(pg_get_userbyid(nspowner)) AS owner, pg_has_role(current_user, nspowner, 'USAGE') AS mine
        FROM pg_namespace WHERE nspname = '${CORABASE_FUNCTION_SCHEMA}'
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
        WHERE n.nspname = '${CORABASE_FUNCTION_SCHEMA}' AND a.privilege_type = 'USAGE'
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
        WHERE c.nspname = '${CORABASE_FUNCTION_SCHEMA}' AND l.nspname = '${LEGACY_CORABASE_SCHEMA}'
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
 * owner of the relation it shows and each wrapper or copy to the owner of its
 * function, where this role may: it holds the current owner's privileges and
 * is a member of the new one (a superuser always). Inside a transaction only —
 * each change runs in a savepoint, so one Postgres still refuses changes
 * nothing.
 */
async function alignCompatOwners(session: RawSqlRunner): Promise<void> {
    const may = (current: string, wanted: string) =>
        `pg_has_role(current_user, ${current}, 'USAGE') AND pg_has_role(current_user, ${wanted}, 'MEMBER')`;
    const views = (set: ViewSet) => `
        SELECT 'VIEW ${set.schema}.' || quote_ident(v.relname), quote_ident(pg_get_userbyid(t.relowner))
        FROM pg_class v
        JOIN pg_class t ON t.relnamespace = to_regnamespace('${CORABASE_TABLE_SCHEMA}') AND t.relname = v.relname
                       AND t.relkind IN ('r', 'p', 'f', 'v', 'm')
        WHERE ${inViewSet(set, "v")}
          AND v.relowner <> t.relowner AND ${may("v.relowner", "t.relowner")}`;
    const changes = await session(`
        SELECT 'SCHEMA ${LEGACY_CORABASE_SCHEMA}' AS object, quote_ident(pg_get_userbyid(c.nspowner)) AS owner
        FROM pg_namespace c, pg_namespace l
        WHERE c.nspname = '${CORABASE_FUNCTION_SCHEMA}' AND l.nspname = '${LEGACY_CORABASE_SCHEMA}'
          AND l.nspowner <> c.nspowner AND ${may("l.nspowner", "c.nspowner")}
        UNION ALL ${views(REBASE_VIEWS)}
        UNION ALL ${views(CORA_VIEWS)}
        UNION ALL
        SELECT 'ROUTINE ${LEGACY_CORABASE_SCHEMA}.' || quote_ident(w.proname) || '(' || pg_get_function_identity_arguments(w.oid) || ')',
               quote_ident(pg_get_userbyid(f.proowner))
        FROM pg_proc w
        JOIN pg_proc f ON f.pronamespace = to_regnamespace('${CORABASE_FUNCTION_SCHEMA}') AND f.proname = w.proname AND f.proargtypes = w.proargtypes
        WHERE w.pronamespace = to_regnamespace('${LEGACY_CORABASE_SCHEMA}')
          AND w.proowner <> f.proowner AND ${may("w.proowner", "f.proowner")}
    `);
    for (const row of changes) {
        await attempt(session, async () => {
            await session(`ALTER ${String(row.object)} OWNER TO ${String(row.owner)}`);
        });
    }
}

/** Record, in `schema_meta`, the relations `set` has a view for (a JSON array of names). */
async function recordViews(session: RawSqlRunner, set: ViewSet, views: string[]): Promise<void> {
    const schema = await metaSchemaOf(session);
    if (!schema) return;
    const meta = await schemaMetaAccess(session, schema);
    if (!meta.write) return;
    const value = literal(JSON.stringify(views.map((view) => view.slice(set.schema.length + 1))));
    await session(`UPDATE ${schema}.schema_meta SET value = ${value}, updated_at = NOW() WHERE key = '${set.recordKey}'`);
    await session(`
        INSERT INTO ${schema}.schema_meta (key, value)
        SELECT '${set.recordKey}', ${value}
        WHERE NOT EXISTS (SELECT 1 FROM ${schema}.schema_meta WHERE key = '${set.recordKey}')
    `);
}

/**
 * Rebuild a view `set` recorded that is missing now, for a relation
 * `corabase` still has: {@link withCompatViewsLifted} drops them for a
 * migration and puts them back afterwards, and a process that died in between
 * never did.
 */
async function restoreRecordedViews(session: RawSqlRunner, set: ViewSet, skipped: string[]): Promise<void> {
    const names = await readRecordedViews(session, set);
    if (names.length > 0) await createCompatViews(session, set, CORABASE_TABLE_SCHEMA, { allTables: true, names }, skipped);
}

/** Whether `<schema>.schema_meta` exists, and whether this role may read and write it. Looked up without naming the schema. */
async function schemaMetaAccess(session: RawSqlRunner, schema: string): Promise<{ read: boolean; write: boolean }> {
    const [row] = await session(`
        SELECT has_table_privilege(c.oid, 'SELECT') AS read,
               has_table_privilege(c.oid, 'SELECT') AND has_table_privilege(c.oid, 'INSERT') AND has_table_privilege(c.oid, 'UPDATE') AS write
        FROM pg_class c
        WHERE c.relnamespace = to_regnamespace('${schema}') AND c.relname = 'schema_meta' AND c.relkind IN ('r', 'p')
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
 * Views in `set`'s schema over `source`'s relations: every table (`allTables`;
 * only `names`, when given — any relation then), and otherwise `schema_meta`
 * alone — the sentinel an older runtime reads its stamp through. A name the
 * view schema already has is left as it is. Where this role may not create in
 * it, the views it would make are named in `skipped`.
 */
async function createCompatViews(
    session: RawSqlRunner,
    set: ViewSet,
    source: string,
    options: { allTables: boolean; names?: string[] },
    skipped: string[]
): Promise<string[]> {
    const invoker = await hasSecurityInvoker(session);
    const only = options.names
        ? `AND c.relname IN (${options.names.length > 0 ? options.names.map(literal).join(", ") : "NULL"})`
        : options.allTables ? "" : "AND c.relname = 'schema_meta'";
    const kinds = options.names ? "('r', 'p', 'f', 'v', 'm')" : "('r', 'p')";
    const tables = await session(`
        SELECT c.relname AS name
        FROM pg_class c
        WHERE c.relnamespace = to_regnamespace('${source}')
          AND c.relkind IN ${kinds}
          ${only}
          AND to_regnamespace('${set.schema}') IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM pg_class o
                          WHERE o.relnamespace = to_regnamespace('${set.schema}') AND o.relname = c.relname)
          AND NOT EXISTS (SELECT 1 FROM pg_type o
                          WHERE o.typnamespace = to_regnamespace('${set.schema}') AND o.typname = c.relname)
        ORDER BY 1
    `);
    if (tables.length === 0) return [];
    const [creatable] = await session(`SELECT has_schema_privilege('${set.schema}', 'CREATE') AS ok`);
    if (creatable?.ok !== true) {
        skipped.push(...tables.map((row) => `view ${set.schema}.${String(row.name)}`));
        return [];
    }
    const made: string[] = [];
    for (const row of tables) {
        const name = String(row.name);
        await session(
            `CREATE VIEW ${set.schema}.${ident(name)}${invoker ? " WITH (security_invoker = true)" : ""} ` +
            `AS SELECT * FROM ${source}.${ident(name)}`
        );
        if (set.marker) await session(`COMMENT ON VIEW ${set.schema}.${ident(name)} IS ${literal(set.marker.comment)}`);
        made.push(`${set.schema}.${name}`);
    }
    if (made.length > 0) await syncCompatViewGrants(session, set, skipped);
    return made;
}

/**
 * Take the compatibility views over `corabase`'s tables out of the way of a
 * migration, and give back the function that puts them back. A view of
 * `SELECT *` pins every column it shows: while it exists, Postgres refuses to
 * change a column's type or drop one (`cannot alter type of a column used by
 * a view or rule`), which is what an auth migration on an old database does.
 * `schema_meta` stays: it is what an older runtime reads its refusal from. A
 * view something of yours depends on stays too (`RESTRICT`); the migration
 * then fails as it would have, and says why.
 *
 * Between the two calls a process of the previous release finds no
 * `cora.<table>` or `rebase.<table>`: a migration that has to run is the
 * moment it could not have served on anyway.
 *
 * @param session a runner on the connection the migration runs on.
 */
export async function liftCompatViews(session: RawSqlRunner): Promise<() => Promise<void>> {
    const lifted = await dropCompatViews(session);
    return async () => {
        if (lifted.length === 0) return;
        const skipped: string[] = [];
        for (const set of [REBASE_VIEWS, CORA_VIEWS]) {
            const names = lifted.filter((view) => view.set === set).map((view) => view.name);
            if (names.length > 0) await createCompatViews(session, set, CORABASE_TABLE_SCHEMA, { allTables: true, names }, skipped);
        }
        warnSkipped(skipped);
    };
}

/** SQL: the compatibility views of `set` over `corabase`'s relations, `schema_meta` aside — the ones {@link dropCompatViews} takes out of the way. */
function liftableViews(set: ViewSet): string {
    return `
        SELECT v.relname AS name
        FROM pg_class v
        JOIN pg_class t ON t.relnamespace = to_regnamespace('${CORABASE_TABLE_SCHEMA}') AND t.relname = v.relname
                       AND t.relkind IN ('r', 'p', 'f', 'v', 'm')
        WHERE ${inViewSet(set, "v")} AND v.relname <> 'schema_meta'`;
}

/** Drop every liftable view of both sets that nothing depends on (`RESTRICT`), and name the ones dropped. */
async function dropCompatViews(session: RawSqlRunner): Promise<Array<{ set: ViewSet; name: string }>> {
    const lifted: Array<{ set: ViewSet; name: string }> = [];
    for (const set of [REBASE_VIEWS, CORA_VIEWS]) {
        const views = await session(`${liftableViews(set)} ORDER BY 1`);
        for (const row of views) {
            const name = String(row.name);
            try {
                await session(`DROP VIEW ${set.schema}.${ident(name)} RESTRICT`);
                lifted.push({ set, name });
            } catch {
                // Something depends on it: left as it is.
            }
        }
    }
    return lifted;
}

/** The relations `set` recorded a view for, under its key; none where this role may not read it. */
async function readRecordedViews(session: RawSqlRunner, set: ViewSet): Promise<string[]> {
    const schema = await metaSchemaOf(session);
    if (!schema) return [];
    const meta = await schemaMetaAccess(session, schema);
    if (!meta.read) return [];
    const [row] = await session(`SELECT value FROM ${schema}.schema_meta WHERE key = '${set.recordKey}'`);
    return recordedNames(row?.value);
}

/**
 * Run `work` — DDL on `corabase`'s tables, sent on this connection or on
 * others — with the compatibility views over those tables (`rebase.<table>`
 * and `cora.<table>`) out of its way, and put them back afterwards, whether it
 * succeeded or not.
 *
 * A view of `SELECT *` pins every column of its table: while it exists,
 * Postgres refuses `ALTER COLUMN … TYPE` and `DROP COLUMN` ("cannot alter type
 * of a column used by a view or rule"), and a `DROP TABLE` without `CASCADE`
 * (2BP01). Every table that moved has one — the framework's, `users`, and every
 * table of yours declared in the framework's schema — so `db push`, `db
 * migrate` and live schema editing wrap the DDL they run in this.
 *
 * Holds the advisory lock the moves and the sync take, for the whole of
 * `work`: a process booting meanwhile waits to sync, rather than putting a view
 * back between two statements of the change. The views come back as they were
 * made — over what the table now has, with the table's grants — except for a
 * table that no longer exists; a view a move recorded and something lost
 * earlier comes back too. Where there are no such views, `work` runs as it is,
 * after one catalogue read.
 *
 * @param session a runner bound to a single connection (not a pool), outside
 *        any transaction; `work` may use it too.
 */
export async function withCompatViewsLifted<T>(session: RawSqlRunner, work: () => Promise<T>): Promise<T> {
    const [facts] = await session(`
        SELECT EXISTS (${liftableViews(REBASE_VIEWS)}) OR EXISTS (${liftableViews(CORA_VIEWS)}) AS views
    `);
    if (facts?.views !== true) return work();
    return underLock(session, async () => {
        const recorded = new Map<ViewSet, string[]>();
        for (const set of [REBASE_VIEWS, CORA_VIEWS]) recorded.set(set, await readRecordedViews(session, set));
        const lifted = await dropCompatViews(session);
        try {
            return await work();
        } finally {
            const back = new Map<ViewSet, string[]>();
            for (const set of [REBASE_VIEWS, CORA_VIEWS]) {
                back.set(set, [...new Set([...lifted.filter((v) => v.set === set).map((v) => v.name), ...(recorded.get(set) ?? [])])]);
            }
            await restoreLiftedViews(session, back);
        }
    });
}

/**
 * Put back the views {@link withCompatViewsLifted} took away, owned as the sync
 * owns them. Never throws: what this cannot put back, the next boot's sync does
 * from the record, and saying so beats hiding the change's own outcome.
 */
async function restoreLiftedViews(session: RawSqlRunner, names: Map<ViewSet, string[]>): Promise<void> {
    const skipped: string[] = [];
    try {
        let made = 0;
        for (const [set, list] of names) {
            if (list.length > 0) made += (await createCompatViews(session, set, CORABASE_TABLE_SCHEMA, { allTables: true, names: list }, skipped)).length;
        }
        if (made > 0) await inTransaction(session, () => alignCompatOwners(session));
    } catch (err) {
        logger.warn(
            "⚠️ The compatibility views taken out of the way of a schema change could not all be put " +
            `back (${err instanceof Error ? err.message : String(err)}). The next boot puts them back.`
        );
    }
    warnSkipped(skipped);
}

/**
 * A compatibility view carries the grants of the relation it shows, and
 * nothing else — on every boot, because a previous release booted against
 * this database grants on whole schemas, and on a server without
 * `security_invoker` a view runs with its owner's rights. There, nothing but
 * `schema_meta` is granted at all. Changed only where it differs; a view
 * this role may not change and that differs is named in `skipped`.
 */
async function syncCompatViewGrants(session: RawSqlRunner, set: ViewSet, skipped: string[]): Promise<void> {
    const invoker = await hasSecurityInvoker(session);
    const views = await session(`
        SELECT v.relname AS name, v.oid AS view_oid, t.oid AS table_oid,
               pg_has_role(current_user, v.relowner, 'USAGE') AS mine
        FROM pg_class v
        JOIN pg_class t ON t.relnamespace = to_regnamespace('${CORABASE_TABLE_SCHEMA}') AND t.relname = v.relname
        WHERE ${inViewSet(set, "v")}
    `);
    const grantee = "CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(a.grantee)) END";
    for (const view of views) {
        const name = `${set.schema}.${ident(String(view.name))}`;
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
        WHERE p.pronamespace = to_regnamespace('${CORABASE_FUNCTION_SCHEMA}')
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
                `⚠️ The compatibility function ${target} could not be brought in step with ${CORABASE_FUNCTION_SCHEMA}.${name}: ` +
                "something depends on its old definition. It keeps working as it was; drop what depends on it, or point that at the " +
                `${CORABASE_FUNCTION_SCHEMA} name, and the next boot replaces it.`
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
                `⚠️ The compatibility ${kind.toLowerCase()} ${target} mirrors nothing in ${CORABASE_FUNCTION_SCHEMA} any more, and was kept: ` +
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
    const call = `${CORABASE_FUNCTION_SCHEMA}.${ident(name)}(${params})`;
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
    const header = new RegExp(`^(CREATE OR REPLACE (?:FUNCTION|PROCEDURE) )(?:"${CORABASE_FUNCTION_SCHEMA}"|${CORABASE_FUNCTION_SCHEMA})\\.`);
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
 * Raise the auth schema stamp to `version`, written with the move itself — in
 * the same transaction — so there is no moment at which the schema has moved
 * and the stamp has not. Only the stamp the previous layout writes
 * (`version - 1`) is raised: a database stamped lower, or not at all, still has
 * auth migrations to run, and a higher stamp here would tell the same boot
 * they had run. Its auth step stamps it once they have. Only where
 * `schema_meta` is one of Corabase's: a project whose users table lives in a
 * schema of its own keeps its stamp there, and the boot raises it.
 */
async function raiseStamp(session: RawSqlRunner, version: number): Promise<void> {
    const schema = await metaSchemaOf(session);
    if (!schema) return;
    await session(`
        UPDATE ${schema}.schema_meta SET value = '${version}', updated_at = NOW()
        WHERE key = 'auth_schema_version' AND value = '${version - 1}'
    `);
}

// ─── Going back ────────────────────────────────────────────────────────────

/** What a revert did, or what stopped it. */
export interface RevertResult {
    reverted: boolean;
    reason?: string;
}

/**
 * Move a database's tables back from `corabase` to `cora`, for a rollback to
 * 0.41: drop the `cora.<table>` views (`RESTRICT`, so anything of yours that
 * depends on one stops it, named in the error), move every relation and type
 * back, rewrite the function bodies that name them as `corabase.<name>`, lower
 * the stamp to 3 and drop the `corabase` schema. One transaction: a refusal
 * changes nothing. A database whose tables are in `cora` already is left as
 * it is; {@link revertCoraSchema} takes that one on to `rebase`.
 *
 * @param session a runner bound to a single connection (not a pool).
 */
export async function revertTablesToCora(session: RawSqlRunner): Promise<RevertResult> {
    const facts = await readCoraSchemaState(session);
    if (facts.state === "conflict") throw new CoraSchemaConflictError();
    if (facts.state === "legacy") return { reverted: false, reason: `already on "${LEGACY_CORABASE_SCHEMA}"` };
    return underLock(session, () => inTransaction(session, async (): Promise<RevertResult> => {
        const [row] = await session(`SELECT to_regnamespace('${CORABASE_TABLE_SCHEMA}') IS NOT NULL AS present`);
        if (row?.present !== true) return { reverted: false, reason: `the tables are not in "${CORABASE_TABLE_SCHEMA}"` };
        // The views first: they hold the names the tables come back to.
        const views = await session(`SELECT v.relname AS name FROM pg_class v WHERE ${inViewSet(CORA_VIEWS, "v")} ORDER BY 1`);
        for (const view of views) await session(`DROP VIEW ${PREVIOUS_CORABASE_TABLE_SCHEMA}.${ident(String(view.name))} RESTRICT`);
        const movable = await readMovable(session, CORABASE_TABLE_SCHEMA);
        const conflicts = await readConflicts(session, movable, CORABASE_TABLE_SCHEMA, PREVIOUS_CORABASE_TABLE_SCHEMA);
        if (conflicts.length > 0) {
            throw new Error(
                `"${PREVIOUS_CORABASE_TABLE_SCHEMA}" already holds ${conflicts.map((c) => `"${c.name}"`).join(", ")}, which would come ` +
                `back from "${CORABASE_TABLE_SCHEMA}". Move or drop ${conflicts.length === 1 ? "it" : "them"} first.`
            );
        }
        const names = new Set(movable.map((o) => o.name));
        const rewrites = await planFunctionRewrites(session, names, CORABASE_TABLE_SCHEMA, PREVIOUS_CORABASE_TABLE_SCHEMA);
        for (const object of movable) {
            await session(`ALTER ${object.kind} ${CORABASE_TABLE_SCHEMA}.${ident(object.name)} SET SCHEMA ${PREVIOUS_CORABASE_TABLE_SCHEMA}`);
        }
        for (const rewrite of rewrites) await session(rewrite.definition);
        const [meta] = await session(`SELECT to_regclass('${PREVIOUS_CORABASE_TABLE_SCHEMA}.schema_meta') IS NOT NULL AS present`);
        if (meta?.present === true) {
            await session(`UPDATE ${PREVIOUS_CORABASE_TABLE_SCHEMA}.schema_meta SET value = '${CORA_SCHEMA_STAMP}', updated_at = NOW()
                WHERE key = 'auth_schema_version' AND value ~ '^[0-9]+$' AND value::int > ${CORA_SCHEMA_STAMP}`);
            await session(`DELETE FROM ${PREVIOUS_CORABASE_TABLE_SCHEMA}.schema_meta WHERE key = '${TABLE_COMPAT_VIEWS_KEY}'`);
        }
        await session(`DROP SCHEMA ${CORABASE_TABLE_SCHEMA} RESTRICT`);
        return { reverted: true };
    }));
}

/**
 * Move a database back to `rebase`, for a rollback to 0.39: drop the
 * compatibility schema object by object (`RESTRICT`, so anything of yours
 * that depends on one of them stops it, named in the error), rename `cora`
 * to `rebase`, lower the auth stamp to 2 and put back the request roles the
 * previous release recorded. One transaction: a refusal changes nothing. Only
 * from the 0.40 / 0.41 layout: a database whose tables are in `corabase` goes
 * back there first ({@link revertTablesToCora}).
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
        const [tables] = await session(`SELECT to_regnamespace('${CORABASE_TABLE_SCHEMA}') IS NOT NULL AS present`);
        if (tables?.present === true) {
            return { reverted: false, reason: `the tables are in "${CORABASE_TABLE_SCHEMA}"; move them back to "${PREVIOUS_CORABASE_TABLE_SCHEMA}" first` };
        }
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
        await session(`ALTER SCHEMA ${CORABASE_FUNCTION_SCHEMA} RENAME TO ${LEGACY_CORABASE_SCHEMA}`);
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
