/**
 * `corabase db pull` — copy a database's contents into local development.
 *
 * The common case is production into local, and the reason it exists is that
 * the alternative is worse: without it people hand-roll a `pg_dump | psql` and
 * get the flags wrong in ways that either fail loudly at 2am or, more often,
 * quietly restore half a schema.
 *
 * Three things this command insists on, because copying a production database
 * onto a laptop is a data-protection event whether or not anyone calls it one:
 *
 * 1. **It says what it is about to do, in full, before doing it** — which
 *    database it will read, which one it will overwrite, and where the data will
 *    come to rest on disk. The target path matters: people forget that
 *    `.rebase/pgdata` is a directory their backup software may be indexing.
 *
 * 2. **It refuses to run unattended without being told to.** The target is
 *    destroyed, so a mistyped `--from` with no confirmation would take the
 *    developer's working database with it.
 *
 * 3. **It will not write to a remote database.** The target is always the local
 *    development database; there is no flag that makes this push. A tool that
 *    can copy in both directions eventually copies in the wrong one.
 *
 * Anonymization is opt-in (`--anonymize`), which is a deliberate choice and not
 * an obviously safe one — the flag nobody types is the flag nobody gets. It is
 * a best-effort pass over columns whose *names* look like personal data, and
 * {@link ANONYMIZE_PATTERNS} says exactly which. It cannot find personal data in
 * a column called `notes`, and this file says so rather than implying a
 * guarantee it cannot keep.
 *
 * What it does guarantee is that it never half-happens: {@link anonymizeCopy}
 * runs the pass in one transaction, and when the pass fails it empties the
 * tables it would have rewritten rather than leave their real values behind.
 */

import { execa } from "execa";
import fs from "fs";
import type { Client } from "pg";
import type { GrantsMode, ProvisionRoleMode } from "@corabase/server-postgres";

import { archiveEncoding, type AttverStrip, stripAttverFromArchive } from "./attver";
import { banner, connectionErrorText, hostOf } from "./connection-banner";
import { PGLITE_EXTENSIONS } from "./constraints";
import { LOCAL_CONNECT_TIMEOUT_MS, LOCAL_QUERY_TIMEOUT_MS } from "./local-timeouts";

/**
 * How one kind of personal-looking column is overwritten.
 *
 * Two forms, because a constant is the most readable replacement and is wrong
 * for exactly one kind of column: a unique one. Every `token_hash` becoming
 * `'REDACTED'` is what `UNIQUE(token_hash)` refused on the second row of
 * `rebase.refresh_tokens` — so on any project where someone had signed in twice.
 */
export interface AnonymizeRule {
    pattern: RegExp;
    /**
     * Only on a table of people (see {@link isPeopleTable}), when set. For a
     * column name that is personal on one table and not on another: a user's
     * `name` is a person's, a tag's is not.
     */
    peopleOnly?: true;
    /** The value for a column no unique index covers, or null to always use the unique form. */
    value: string | null;
    /** The unique form is `prefix` + random hex + `suffix`, cut to fit the column. */
    prefix: string;
    suffix: string;
}

/**
 * Tables whose rows are people, by name: `rebase.users`, the blog scaffold's
 * `authors`, and the usual spellings of a project's own. Singular or plural.
 */
const PERSON_TABLES = /^(users?|user_profiles?|profiles?|people|persons?|members?|customers?|contacts?|employees?|authors?)$/i;

/** An email address column, by name: the email rule's own pattern. */
const EMAIL_COLUMN = /^(.*_)?e?mail(_.*)?$/i;

/** The column types a replacement string fits. */
const TEXTUAL_TYPES = new Set(["text", "character varying", "varchar", "character", "char", "citext"]);

function isTextual(column: ColumnRef): boolean {
    return TEXTUAL_TYPES.has(column.dataType.toLowerCase());
}

/** `"schema"."table"`, the key a column's table is known by. */
function tableKey(column: ColumnRef): string {
    return `${quoteIdentifier(column.schema)}.${quoteIdentifier(column.table)}`;
}

/**
 * The tables whose rows are people: those {@link PERSON_TABLES} names, and any
 * that holds an email address column.
 *
 * The second is what reaches the tables no list of names could: a row with an
 * address of its own is a person's, so its `name` is one too. The blog
 * scaffold's `authors` (`name`, `email`, `picture`) arrived with every name
 * as it was. A table of organisations with a contact address gets its `name`
 * redacted too, which costs a local copy little.
 */
export function peopleTables(columns: readonly ColumnRef[]): Set<string> {
    const people = new Set<string>();
    for (const column of columns) {
        if (PERSON_TABLES.test(column.table) || (EMAIL_COLUMN.test(column.column) && isTextual(column))) {
            people.add(tableKey(column));
        }
    }
    return people;
}

/**
 * Column-name patterns the anonymizer overwrites.
 *
 * Names, not contents: inspecting values would be slower, and would still miss
 * the same things. This is a reasonable-effort measure for making a local copy
 * less dangerous, and it is not a compliance control.
 */
export const ANONYMIZE_PATTERNS: readonly AnonymizeRule[] = [
    // Emails are unique in practice even where nothing enforces it, so they
    // always get a value of their own.
    { pattern: EMAIL_COLUMN, value: null, prefix: "user-", suffix: "@example.invalid" },
    { pattern: /^(.*_)?(phone|mobile|tel|telephone)(_.*)?$/i, value: "+10000000000", prefix: "+1-", suffix: "" },
    // `display_name` is how `rebase.users` holds every user's name.
    {
        pattern: /^(.*_)?(display_name|first_name|last_name|full_name|middle_name|family_name|surname|given_name)(_.*)?$/i,
        value: "Redacted",
        prefix: "Redacted-",
        suffix: ""
    },
    // A bare `name` is a person's only on a table of people.
    { pattern: /^name$/i, peopleOnly: true, value: "Redacted", prefix: "Redacted-", suffix: "" },
    { pattern: /^(.*_)?(address|street|postcode|zip|zipcode)(_.*)?$/i, value: "Redacted", prefix: "Redacted-", suffix: "" },
    { pattern: /^(.*_)?(ssn|tax_id|national_id|passport)(_.*)?$/i, value: "REDACTED", prefix: "REDACTED-", suffix: "" },
    { pattern: /^(.*_)?(password|password_hash|secret|token|api_key|access_token|refresh_token)(_.*)?$/i, value: "REDACTED", prefix: "REDACTED-", suffix: "" },
    { pattern: /^(.*_)?(ip|ip_address|user_agent)(_.*)?$/i, value: "REDACTED", prefix: "REDACTED-", suffix: "" }
];

/** The rule that overwrites this column, if any. A people-only rule applies only on a table of people. */
function ruleFor(columnName: string, onPeopleTable: boolean): AnonymizeRule | undefined {
    return ANONYMIZE_PATTERNS.find((rule) => rule.pattern.test(columnName) && (!rule.peopleOnly || onPeopleTable));
}

/**
 * Whether a column of this name is overwritten. A table is judged a table of
 * people by its name here; {@link anonymizableColumns}, which sees the
 * table's other columns, also counts one that holds an email address.
 */
export function shouldAnonymize(columnName: string, table?: string): boolean {
    return ruleFor(columnName, table !== undefined && PERSON_TABLES.test(table)) !== undefined;
}

/** A text-ish column the anonymizer can overwrite without a type error. */
export interface ColumnRef {
    schema: string;
    table: string;
    column: string;
    dataType: string;
    /** `character_maximum_length`: null or absent for an unbounded type. */
    maxLength?: number | null;
    /** Covered by a unique index — a primary key, a UNIQUE constraint, or a unique expression index. */
    unique?: boolean;
}

/** Random hex of this length, per row. `gen_random_uuid()` is core since PostgreSQL 13. */
function randomHex(length: number): string {
    return `left(replace(gen_random_uuid()::text, '-', ''), ${length})`;
}

function sqlLiteral(value: string): string {
    return `'${value.replace(/'/g, "''")}'`;
}

/**
 * Fewest random hex digits a unique replacement keeps. Twelve is 16^12 values:
 * a collision needs millions of rows, where eight would need tens of thousands.
 */
const MIN_UNIQUE_HEX = 12;

/**
 * The SQL expression that overwrites one column, or null when no rule names it.
 *
 * Unique per row when an index makes the column unique, and always cut to the
 * column's declared length — `zip char(5)` refused `'Redacted'` outright, and a
 * failed statement now empties the tables rather than skip one. To fit a short
 * unique column the prefix goes first, then the suffix, and the random part is
 * kept to at least {@link MIN_UNIQUE_HEX} digits while there is room for them.
 * A NULL stays NULL: an empty optional field is not personal data.
 */
export function replacementFor(column: ColumnRef, onPeopleTable = PERSON_TABLES.test(column.table)): string | null {
    const rule = ruleFor(column.column, onPeopleTable);
    if (!rule) return null;
    const limit = typeof column.maxLength === "number" && column.maxLength > 0 ? column.maxLength : null;

    let value: string;
    if (rule.value !== null && !column.unique) {
        value = sqlLiteral(limit === null ? rule.value : rule.value.slice(0, limit));
    } else {
        const shapes = [[rule.prefix, rule.suffix], ["", rule.suffix], ["", ""]];
        const fitting = shapes.find(([prefix, suffix]) =>
            limit === null || limit - prefix.length - suffix.length >= MIN_UNIQUE_HEX);
        const [prefix, suffix] = fitting ?? ["", ""];
        const hex = Math.min(32, limit === null ? 32 : limit - prefix.length - suffix.length);
        value = `concat(${sqlLiteral(prefix)}, ${randomHex(Math.max(1, hex))}, ${sqlLiteral(suffix)})`;
    }

    const name = quoteIdentifier(column.column);
    return `CASE WHEN ${name} IS NULL THEN NULL ELSE ${value} END`;
}

/** A double-quoted identifier, with any `"` in it doubled — a table called `order` or `a"b` still works. */
export function quoteIdentifier(name: string): string {
    return `"${name.replace(/"/g, '""')}"`;
}

/**
 * Anonymizable columns: name looks personal, and the type can hold the
 * replacement.
 *
 * The type check is what stops this generating `UPDATE … SET user_id =
 * 'Redacted'` for an integer column called `user_id_email_seq` and failing the
 * whole pass on a technicality.
 */
export function anonymizableColumns(columns: readonly ColumnRef[]): ColumnRef[] {
    const people = peopleTables(columns);

    return columns.filter((column) =>
        isTextual(column) && ruleFor(column.column, people.has(tableKey(column))) !== undefined);
}

/** `"schema"."table"` for each table the pass rewrites, sorted. */
export function anonymizedTables(columns: readonly ColumnRef[]): string[] {
    return [...new Set(anonymizableColumns(columns).map(tableKey))].sort();
}

/** `UPDATE` statements for one anonymization pass, in a stable order. */
export function anonymizeStatements(columns: readonly ColumnRef[]): string[] {
    const people = peopleTables(columns);
    const byTable = new Map<string, ColumnRef[]>();
    for (const column of anonymizableColumns(columns)) {
        const key = tableKey(column);
        byTable.set(key, [...(byTable.get(key) ?? []), column]);
    }

    return [...byTable.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([table, cols]) => {
            const assignments = [...cols]
                .sort((a, b) => a.column.localeCompare(b.column))
                .map((column) => `${quoteIdentifier(column.column)} = ${replacementFor(column, people.has(table))}`)
                .join(", ");

            return `UPDATE ${table} SET ${assignments};`;
        });
}

/**
 * Every column the pass could overwrite, with what decides how.
 *
 * Base tables only — a view has an `email` column too, and is not something to
 * UPDATE. Generated columns are skipped for the same reason: `email_domain
 * GENERATED ALWAYS AS (…)` matches by name and refuses any value but DEFAULT,
 * and it follows the column it is generated from anyway. An extension type such
 * as `citext` reports `USER-DEFINED`, so its own name is what is compared.
 *
 * `unique` comes from the indexes, through `pg_depend` as well as `indkey`: a
 * unique index on `lower(email)` names no column in `indkey`, and is exactly
 * what a constant replacement would violate.
 */
export const ANONYMIZE_COLUMNS_SQL = `
WITH unique_columns AS (
    SELECT DISTINCT i.indrelid AS relid, a.attname AS column_name
      FROM pg_index i
      JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum > 0 AND NOT a.attisdropped
     WHERE i.indisunique
       AND (a.attnum = ANY (i.indkey)
            OR EXISTS (SELECT 1 FROM pg_depend d
                        WHERE d.classid = 'pg_class'::regclass AND d.objid = i.indexrelid
                          AND d.refclassid = 'pg_class'::regclass AND d.refobjid = i.indrelid
                          AND d.refobjsubid = a.attnum))
)
SELECT c.table_schema AS "schema",
       c.table_name AS "table",
       c.column_name AS "column",
       CASE WHEN c.data_type = 'USER-DEFINED' THEN c.udt_name ELSE c.data_type END AS "dataType",
       c.character_maximum_length AS "maxLength",
       (u.column_name IS NOT NULL) AS "unique"
  FROM information_schema.columns c
  JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
  LEFT JOIN unique_columns u
         ON u.relid = format('%I.%I', c.table_schema, c.table_name)::regclass AND u.column_name = c.column_name
 WHERE t.table_type = 'BASE TABLE'
   AND c.is_generated = 'NEVER'
   AND c.table_schema NOT IN ('pg_catalog', 'information_schema')`;

/** How {@link anonymizeCopy} ended. */
export type AnonymizeOutcome =
    | { ok: true; tables: string[] }
    | {
        ok: false;
        /** Why the pass failed. Nothing it wrote was kept. */
        error: string;
        /** The tables emptied instead, so none of their real values are left. */
        emptied: string[];
        /** Why they could not be emptied, when they could not: the copy then holds real data. */
        emptyError: string | null;
    };

function errorText(error: unknown): string {
    return error instanceof Error && error.message ? error.message : String(error);
}

/**
 * Overwrite the personal-looking columns of a restored copy, all or nothing.
 *
 * One transaction, so a failure part-way leaves no table half done — the old
 * pass ran its UPDATEs one by one, so a failure on `rebase.refresh_tokens` left
 * `public.authors` anonymized and `rebase.users` holding every real email.
 *
 * A rollback alone would be worse than that, though: it puts back the real
 * value of every column, in a copy the developer asked to be anonymized. So on
 * failure the tables the pass would have rewritten are emptied (`TRUNCATE …
 * CASCADE`, which takes the rows that reference them too), and the outcome
 * says which — or, if even that failed, says the copy holds real data, so the
 * caller can say it louder.
 *
 * `row_security = off` makes a role that RLS would filter fail the pass instead
 * of rewriting only the rows its policies show it, which looked like success.
 */
export async function anonymizeCopy(client: Client): Promise<AnonymizeOutcome> {
    let listed = false;
    let tables: string[] = [];
    try {
        const { rows } = await client.query<ColumnRef>(ANONYMIZE_COLUMNS_SQL);
        tables = anonymizedTables(rows);
        listed = true;
        await client.query("BEGIN");
        await client.query("SET LOCAL row_security = off");
        for (const statement of anonymizeStatements(rows)) await client.query(statement);
        await client.query("COMMIT");

        return { ok: true, tables };
    } catch (error) {
        const reason = errorText(error);
        await client.query("ROLLBACK").catch(() => undefined);
        if (!listed) {
            return { ok: false, error: reason, emptied: [], emptyError: "the tables to empty could not be listed" };
        }
        if (tables.length === 0) return { ok: false, error: reason, emptied: [], emptyError: null };
        try {
            await client.query(`TRUNCATE TABLE ${tables.join(", ")} CASCADE`);

            return { ok: false, error: reason, emptied: tables, emptyError: null };
        } catch (emptyError) {
            return { ok: false, error: reason, emptied: [], emptyError: errorText(emptyError) };
        }
    }
}

/**
 * Schemas the restored copy needs the app role provisioned on.
 *
 * `pg_dump --no-privileges` strips every GRANT, so a pulled database arrives
 * with its RLS policies and its `FORCE ROW LEVEL SECURITY` intact and no
 * privileges behind them. Measured on a 30-table project: 68 policies restored,
 * 14 tables with RLS on, and **0** grants to `rebase_user` — where the source
 * had 60. Reading one table as the role Corabase serves every request through:
 *
 *     source:  6
 *     copy:    ERROR: permission denied for table leads
 *
 * The dump flags are right and stay: without `--no-owner`/`--no-privileges`
 * every `ALTER … OWNER TO` and `GRANT … TO <prod role>` in the dump fails
 * against roles that do not exist on a laptop, and buries the real output. The
 * repair belongs after the restore, and belongs to `ensureAppRole` — the same
 * routine boot and `corabase db push` call — rather than to a second list of
 * grants written here.
 *
 * Which schemas: every non-system schema the restored database actually has.
 * Boot knows its `managedSchemas` from the collections; a restore knows only
 * what arrived, and a source may carry schemas this project does not declare.
 * `pg_catalog`, `information_schema` and the `pg_*` internals are never ours to
 * grant on and PostgreSQL would refuse anyway.
 */
export function provisionableSchemas(rows: readonly { schema: string }[]): string[] {
    const skip = (name: string) => name === "information_schema" || name.startsWith("pg_");

    return [...new Set(rows.map((row) => row.schema))].filter((name) => !skip(name)).sort();
}

/** A declared table, by schema and name. */
export interface DeclaredTableName {
    schema: string;
    table: string;
}

/**
 * The tables the project at `projectRoot` declares (views aside), or
 * `undefined` when that cannot be said: its schema does not load, or it
 * declares none yet — a pull taken before `corabase schema introspect`. The
 * re-grant reads `undefined` as "unknown", never as "none".
 *
 * @param aliases module specifiers mapped to files, for tests (see `loadProjectSchema`).
 */
export async function declaredTablesFor(
    projectRoot: string,
    aliases?: Record<string, string>
): Promise<DeclaredTableName[] | undefined> {
    try {
        const { loadProjectSchema } = await import("../utils/project-schema");
        const { resolveSchemaDir } = await import("../utils/schema-dir");
        const { compiled } = await loadProjectSchema(projectRoot, resolveSchemaDir(projectRoot), aliases);
        const tables = compiled.descriptors
            .filter((descriptor) => descriptor.kind !== "view")
            .map((descriptor) => ({ schema: descriptor.schema, table: descriptor.table }));
        return tables.length > 0 ? tables : undefined;
    } catch {
        return undefined;
    }
}

/**
 * Give each request role back what `pg_dump --no-privileges` stripped, with
 * the grant tier boot and `corabase db push` run — and, like them, the declared
 * tables, so a project's `public.jobs` (RLS off, `rls: "unmanaged"`) is
 * granted rather than withheld as if it were Corabase's queue. With the declared
 * tables unknown, the internal-table sweep takes nothing back outside `rebase`.
 */
export async function regrantRequestRoles(
    runSql: (text: string) => Promise<Record<string, unknown>[]>,
    schemas: string[],
    settings: { roles: readonly string[]; provisionRole: ProvisionRoleMode; grants: GrantsMode },
    declared: readonly DeclaredTableName[] | undefined
): Promise<void> {
    const { ensureAppRole } = await import("@corabase/server-postgres");
    for (const role of settings.roles) {
        await ensureAppRole(runSql, schemas, {
            role,
            provisionRole: settings.provisionRole,
            grants: settings.grants,
            declaredTables: declared,
            declaredTablesUnknown: declared === undefined
        });
    }
}

/**
 * libpq's `keyword=value` form (`host=db.example.com port=5432 dbname=app`):
 * one or more pairs, a value bare or single-quoted with `\'` and `\\` escapes.
 */
const KEYWORD_VALUE_DSN = /^\s*[a-z_]+\s*=\s*(?:'(?:[^'\\]|\\.)*'|[^\s']+)(?:\s+[a-z_]+\s*=\s*(?:'(?:[^'\\]|\\.)*'|[^\s']+))*\s*$/i;

/** One keyword's value in a `keyword=value` connection string, unquoted. */
function keywordValue(dsn: string, keyword: string): string | null {
    const match = new RegExp(`(?:^|\\s)${keyword}\\s*=\\s*('(?:[^'\\\\]|\\\\.)*'|[^\\s']+)`, "i").exec(dsn);
    if (!match) return null;
    const value = match[1];
    return value.startsWith("'") ? value.slice(1, -1).replace(/\\(.)/g, "$1") : value;
}

/**
 * Why a `--from` value is not a connection string pg_dump reads, or null
 * when it is one: a `postgres://` or `postgresql://` URL, or libpq's
 * `keyword=value` pairs.
 *
 * Asked before anything else, because the answer is known from the string:
 * `--from garbage --yes` printed "This will replace your local database.
 * From (unparseable connection string)" and started dumping before pg_dump
 * refused it. The value is never quoted back: it may carry a password in a
 * shape no redaction recognises.
 */
export function sourceProblem(source: string): string | null {
    const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(source)?.[1]?.toLowerCase();
    if (scheme !== undefined) {
        if (scheme !== "postgres" && scheme !== "postgresql") {
            return `it is a ${scheme}:// URL, and a pull copies from PostgreSQL (postgres:// or postgresql://)`;
        }
        try {
            new URL(source);
            return null;
        } catch {
            return "it starts like a postgres:// URL but is not a valid one";
        }
    }
    if (KEYWORD_VALUE_DSN.test(source)) return null;
    return "it is neither a postgres:// URL nor libpq keyword=value pairs";
}

/** Host and database of a connection string, with no credentials in it. */
export function describeTarget(connectionString: string): string {
    try {
        const url = new URL(connectionString);
        const database = url.pathname.replace(/^\//, "") || "(default)";

        return `${url.hostname}${url.port ? `:${url.port}` : ""}/${database}`;
    } catch {
        if (KEYWORD_VALUE_DSN.test(connectionString)) {
            const host = keywordValue(connectionString, "host") ?? keywordValue(connectionString, "hostaddr") ?? "(local socket)";
            const port = keywordValue(connectionString, "port");
            return `${host}${port ? `:${port}` : ""}/${keywordValue(connectionString, "dbname") ?? "(default)"}`;
        }
        // Never echo the raw string: it carries a password, and this line is
        // printed to a terminal people paste into issues.
        return "(unparseable connection string)";
    }
}

/**
 * What the local database runs on.
 *
 * `pglite` is the managed development database: one PGlite session behind a
 * socket server. Three things a restore relies on are not there. The server
 * runs each protocol message on its own, so the `CopyData` that follows a
 * `COPY … FROM stdin` never reaches the backend waiting for it: the COPY fails
 * on "unexpected EOF", and the session stops answering anyone until the daemon
 * is killed. It cannot convert between encodings, so a dump in any encoding
 * but UTF8 does the same at its first statement (see {@link encodingRefusal}).
 * And every connection shares that one session, so what pg_restore `SET`s for
 * itself stays set for everyone after it disconnects.
 */
export type PullTargetEngine = "postgres" | "pglite";

export interface PullPlan {
    /** Where the data comes from. */
    source: string;
    /** Where it lands. Always local. */
    target: string;
    anonymize: boolean;
    /** Schemas to copy. Empty means every non-system schema. */
    schemas: string[];
    /**
     * What the target runs on, which decides how the dump carries its rows.
     * Absent means `postgres`. {@link dumpSource} reads it off the target.
     */
    targetEngine?: PullTargetEngine;
}

/**
 * Rows per `INSERT` in a dump for the managed database.
 *
 * One per statement restored 100k rows in 8s; a hundred took 0.8s. A hundred
 * 512KB rows, a 100MB statement, still went in.
 */
const ROWS_PER_INSERT = 100;

/**
 * `pg_dump` arguments for the source.
 *
 * `--no-owner` and `--no-acl` because the roles on a production server do not
 * exist locally, and without them every `ALTER … OWNER TO` in the dump fails and
 * buries the real output in noise. `--format=custom` so `pg_restore` can be told
 * to continue past errors selectively rather than all-or-nothing.
 *
 * For the managed database the rows travel as `INSERT`s, which PGlite takes
 * like any other statement, instead of `COPY` data, which it cannot take at
 * all — see {@link PullTargetEngine}. The copy is the same; only how the rows
 * are written in the dump differs.
 */
export function dumpArgs(plan: PullPlan): string[] {
    const args = ["--format=custom", "--no-owner", "--no-acl", "--no-privileges"];
    if (plan.targetEngine === "pglite") args.push(`--rows-per-insert=${ROWS_PER_INSERT}`);
    for (const schema of plan.schemas) args.push("--schema", schema);
    args.push("--dbname", splitPassword(plan.source).connectionString);

    return args;
}

/** The environment `pg_dump` runs with: the source's password, if it has one. */
export function dumpEnv(plan: PullPlan): Record<string, string> {
    return passwordEnv(plan.source);
}

/** The environment `pg_restore` runs with: the target's password, if it has one. */
export function restoreEnv(plan: PullPlan): Record<string, string> {
    return passwordEnv(plan.target);
}

function passwordEnv(connectionString: string): Record<string, string> {
    const { password } = splitPassword(connectionString);
    return password === null ? {} : { PGPASSWORD: password };
}

/**
 * A libpq connection string without its password, and the password.
 *
 * The password goes in `PGPASSWORD`, never on a command line, where every
 * process listing can read it and every failure prints it back (execa's error
 * repeats the command). The same rule `db backup` follows; this mirrors
 * `splitPassword` in `@corabase/server-postgres`'s connection-string utils,
 * which is not exported. Covers the user-info password and a `password=`
 * parameter; anything that does not parse as a postgres URL is left alone.
 */
function splitPassword(connectionString: string): { connectionString: string; password: string | null } {
    let url: URL;
    try {
        url = new URL(connectionString);
    } catch {
        return { connectionString, password: null };
    }
    if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") return { connectionString, password: null };

    const fromUserInfo = url.password ? decodePercent(url.password) : null;
    const fromParameter = url.searchParams.get("password");
    if (fromUserInfo === null && fromParameter === null) return { connectionString, password: null };

    url.password = "";
    if (fromParameter !== null) {
        url.searchParams.delete("password");
        // By hand: URLSearchParams writes a space as `+`, which libpq reads literally.
        url.search = Array.from(url.searchParams.entries())
            .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
            .join("&");
    }
    return { connectionString: url.toString(), password: fromUserInfo ?? fromParameter };
}

function decodePercent(value: string): string {
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
}

/**
 * `pg_restore` arguments for the target.
 *
 * It restores into schemas {@link restoreCopy} has already emptied, so
 * `--clean --if-exists` drops nothing that is there; it stays for whatever a
 * dump holds outside them — an extension, say — which would otherwise fail as
 * already existing. `--no-owner` for the same reason as the dump.
 */
export function restoreArgs(plan: PullPlan, dumpFile: string): string[] {
    return ["--clean", "--if-exists", "--no-owner", "--no-privileges", "--dbname", splitPassword(plan.target).connectionString, dumpFile];
}

/**
 * Is this PostgreSQL client tool on PATH, and what version? Both are checked
 * before anything destructive: discovering `pg_restore` is missing after the
 * dump has been taken — or after `--clean` has emptied the target — is the
 * worst possible ordering.
 */
export async function findPgTool(tool: "pg_dump" | "pg_restore"): Promise<string | null> {
    try {
        const { stdout } = await execa(tool, ["--version"]);

        return stdout.trim();
    } catch {
        return null;
    }
}

/** PGlite names itself in `version()`: `PostgreSQL 18.3 (PGlite 0.5.6) on wasm32-…`. */
function engineOf(version: string): PullTargetEngine {
    return /\bPGlite\b/i.test(version) ? "pglite" : "postgres";
}

/** The major version `version()` names: 15 for `PostgreSQL 15.19 on aarch64-…`. Null when it names none. */
function majorVersionOf(version: string): number | null {
    const major = /\bPostgreSQL (\d+)/.exec(version)?.[1];
    return major === undefined ? null : Number(major);
}

const NOTHING_CHANGED = "Nothing was changed: the local database is as it was.";

/** What the target database runs on, or why it could not be asked. */
async function readTargetEngine(target: string): Promise<{ engine: PullTargetEngine } | { error: unknown }> {
    const { Client } = await import("pg");
    const client = new Client({
        connectionString: target,
        connectionTimeoutMillis: LOCAL_CONNECT_TIMEOUT_MS,
        query_timeout: LOCAL_QUERY_TIMEOUT_MS
    });
    client.on("error", () => undefined);
    try {
        await client.connect();
        const { rows } = await client.query<{ version: string }>("SELECT version() AS version");

        return { engine: engineOf(rows[0]?.version ?? "") };
    } catch (error) {
        return { error };
    } finally {
        await client.end().catch(() => undefined);
    }
}

/** How {@link dumpSource} ended. */
export type DumpOutcome =
    | {
        ok: true;
        /** The plan the dump was taken for, with its target's engine read: what {@link restoreCopy} takes. */
        plan: PullPlan;
    }
    | {
        ok: false;
        /** What failed and what to do, as plain lines for the caller to print. Nothing was changed. */
        lines: string[];
    };

/**
 * `pg_dump` the source into `dumpFile`, in the form the target can restore.
 *
 * It asks the target what it runs on first — the managed database cannot take
 * `COPY` data, see {@link PullTargetEngine} — which also finds a local
 * database that is not there before anything is read from the source.
 *
 * pg_dump's stderr is kept rather than shown as it arrives, so a failure is
 * reported once, in the reader's terms: an unreachable source, or credentials
 * it refused, get the banner every database command prints for a connection
 * that failed, and anything else is pg_dump's own words with a line saying
 * nothing was changed. A dump that succeeds with warnings still shows them.
 * A dump that fails leaves no file behind.
 */
export async function dumpSource(plan: PullPlan, dumpFile: string): Promise<DumpOutcome> {
    try {
        const outcome = await dumpInto(plan, dumpFile);
        if (!outcome.ok) fs.rmSync(dumpFile, { force: true });

        return outcome;
    } catch (error) {
        fs.rmSync(dumpFile, { force: true });
        throw error;
    }
}

async function dumpInto(plan: PullPlan, dumpFile: string): Promise<DumpOutcome> {
    let targetEngine = plan.targetEngine;
    if (!targetEngine) {
        const read = await readTargetEngine(plan.target);
        if ("error" in read) {
            return {
                ok: false,
                lines: banner(`Cannot connect to PostgreSQL at ${hostOf(plan.target)}`,
                    `The driver said: ${connectionErrorText(read.error)}`, [
                        "That is the local database the pull would replace, and nothing",
                        "was read from the source.",
                        "Start it — `corabase dev` starts the managed one, `corabase dev --docker`",
                        "Postgres in Docker — or check DATABASE_URL in .env, then pull again."
                    ])
            };
        }
        targetEngine = read.engine;
    }

    const planned: PullPlan = { ...plan, targetEngine };
    const run = await execa("pg_dump", [...dumpArgs(planned), "--file", dumpFile], {
        env: dumpEnv(planned),
        stdin: "ignore",
        stdout: "inherit",
        stderr: "pipe",
        reject: false
    });
    if (run.exitCode === 0) {
        if (run.stderr.trim()) process.stderr.write(`${run.stderr.trimEnd()}\n`);

        return { ok: true, plan: planned };
    }

    return { ok: false, lines: describeDumpFailure(plan.source, run) };
}

/**
 * Why `pg_dump` could not read the source, as plain lines for the caller to
 * print. The dump is taken before anything local is touched, so every one of
 * them ends the same way: nothing was changed.
 */
export function describeDumpFailure(source: string, run: RestoreRun): string[] {
    if (run.signal) return [`✗ pg_dump was stopped by ${run.signal} before it finished.`, NOTHING_CHANGED];
    if (run.exitCode === undefined) {
        return [
            `✗ pg_dump could not be started (${run.code ?? "unknown error"}).`,
            NOTHING_CHANGED,
            "Check that the PostgreSQL client tools are installed (`pg_dump --version`)."
        ];
    }

    const stderr = (run.stderr ?? "").trim();
    const host = hostOf(source);
    const error = /pg_dump: error: (.+)/.exec(stderr)?.[1]?.trim() ?? null;
    const said = error ? `pg_dump said: ${error}` : null;

    if (/could not translate host name|could not connect to server|connection to server .* failed: (?:Connection refused|timeout expired|No route to host|Network is unreachable|Operation timed out|Host is down)/i.test(stderr)) {
        return banner(`Cannot connect to PostgreSQL at ${host}`, said, [
            "That is the database --from names, which the pull reads.",
            NOTHING_CHANGED,
            "Check the host and port in --from, and that this machine can reach",
            "that server: a VPN, an allow-list, or an SSH tunnel."
        ]);
    }
    if (/password authentication failed|no pg_hba\.conf entry|role "[^"]+" does not exist/i.test(stderr)) {
        let user = "unknown";
        try {
            user = decodePercent(new URL(source).username) || "unknown";
        } catch { /* named as unknown */ }
        return banner(`Authentication failed for user "${user}" at ${host}`, said, [
            "PostgreSQL rejected the credentials --from carries.",
            NOTHING_CHANGED,
            "Check the user and password in --from."
        ]);
    }
    // The server answered and has no database of that name: a typo in
    // --from, usually, or a database not created yet.
    const missing = /database "([^"]+)" does not exist/i.exec(stderr)?.[1];
    if (missing) {
        return banner(`Database "${missing}" does not exist at ${host}`, said, [
            "That is the database --from names, which the pull reads.",
            NOTHING_CHANGED,
            "Check the database name in --from."
        ]);
    }

    const versions = /server version mismatch/i.test(stderr)
        ? ["pg_dump is older than the server: install client tools at least as new as it (`brew install libpq`)."]
        : [];
    return [
        ...(stderr ? stderr.split("\n") : []),
        `✗ pg_dump could not dump ${describeTarget(source)} (exit code ${run.exitCode}).`,
        NOTHING_CHANGED,
        ...versions
    ];
}

/** The fields of a finished `pg_restore` (or `pg_dump`) run that decide {@link restoreOutcome}. */
export interface RestoreRun {
    exitCode?: number;
    signal?: string;
    /** A spawn failure's code — `ENOENT` when the binary vanished. */
    code?: string;
    stderr?: string;
}

/** What a `pg_restore` run says about the copy. */
export interface RestoreRunOutcome {
    /** Whether anything can have arrived — what decides whether an anonymization pass has data to redact. */
    started: boolean;
    /** Null when the copy is complete. */
    failure: string | null;
    /**
     * What to do about the failure. "Pull again" only where a second pull is
     * what finishes the job: everything else repeats until its cause is fixed.
     */
    advice: string | null;
    /**
     * Something the copy did that is worth one line, whether or not it
     * succeeded — see {@link attverNotice} and {@link transactionTimeoutNotice}.
     */
    notice?: string;
}

/**
 * What a finished `pg_restore` says about the copy.
 *
 * The target was emptied before anything was written, so every way this can
 * end short of exit 0 leaves a partial or empty local database, and none of
 * them may be reported as a copy. A non-zero exit is pg_restore saying it
 * skipped statements — "errors ignored on restore: N" — and whatever those
 * statements created (a table, its rows, an RLS policy) is missing locally.
 *
 * Restoring into an emptied database, those errors come from what the source
 * holds that this Postgres cannot create — an extension it does not have, a
 * feature of a newer server — and a second pull meets them again. So the
 * advice names that, rather than "pull again", which sent people in a loop.
 * On the managed database an extension cannot be installed at all, so the
 * advice there is Postgres in Docker.
 *
 * One cause is named for what it is: a target refusing `pg_attver`, which
 * means the local pg_dump is older than the source server and the dump could
 * not be edited to drop the key (`attver`, what {@link stripAttverFromArchive}
 * said, tells why).
 *
 * One error is known to cost the copy nothing, and does not fail it: a target
 * older than PostgreSQL 17 (`targetMajor`, read from its `version()`) refusing
 * the `SET transaction_timeout` a pg_dump 17 or newer writes at the top of
 * every dump — see {@link onlyTransactionTimeoutRefused}. Only when it is the
 * one kind of error in the run; the copy is then complete, and the outcome
 * carries a notice saying why pg_restore's error was harmless.
 */
export function restoreOutcome(
    run: RestoreRun,
    engine: PullTargetEngine = "postgres",
    attver: AttverStrip | null = null,
    targetMajor: number | null = null
): RestoreRunOutcome {
    if (run.signal) {
        return {
            started: true,
            failure: `pg_restore was stopped by ${run.signal} before it finished.`,
            advice: "It was interrupted, not refused: pull again to finish the copy."
        };
    }
    if (run.exitCode === undefined) {
        return {
            started: false,
            failure: `pg_restore could not be started (${run.code ?? "unknown error"}).`,
            advice: "Check that the PostgreSQL client tools are installed (`pg_restore --version`), then pull again."
        };
    }
    if (run.exitCode === 0) return { started: true, failure: null, advice: null };
    if (run.exitCode === 1 && targetMajor !== null && targetMajor < TRANSACTION_TIMEOUT_SINCE) {
        const refused = onlyTransactionTimeoutRefused(run.stderr ?? "");
        if (refused !== null) {
            return { started: true, failure: null, advice: null, notice: transactionTimeoutNotice(targetMajor, refused) };
        }
    }

    const ignored = /errors ignored on restore: (\d+)/.exec(run.stderr ?? "");
    const refusedAttver = (run.stderr ?? "").includes("unrecognized parameter \"pg_attver\"");
    const repeats = refusedAttver
        ? attverAdvice(attver)
        : engine === "pglite"
            ? "Pulling again repeats these errors until what they name is fixed — most often an extension the "
                + `source uses that the managed database does not have (it has ${PGLITE_EXTENSIONS.map(extension => extension.name).join(", ")}). `
                + "Pull into Postgres in Docker instead (`corabase db pull --docker`), or pull only the schemas that do "
                + "not need it (--schema)."
            : "Pulling again repeats these errors until what they name is fixed — most often an extension "
                + "the source uses that this Postgres does not have installed. Install it here, or pull only the schemas "
                + "that do not need it (--schema).";

    return {
        started: true,
        failure: ignored
            ? `pg_restore could not restore ${ignored[1]} object(s) — the errors are above.`
            : `pg_restore exited with code ${run.exitCode} — the errors are above.`,
        advice: repeats
    };
}

/**
 * What to do when the target refused the dump's `pg_attver` options: they are
 * there because the local pg_dump is older than the server it dumped from,
 * and a pg_dump at least as new leaves them out.
 */
function attverAdvice(attver: AttverStrip | null): string {
    const older = attver?.dumpVersion && attver.serverVersion
        ? `Your pg_dump (${attver.dumpVersion}) is older than the server it dumped from (${attver.serverVersion})`
        : "Your pg_dump is older than the server it dumped from";
    const skipped = attver?.skipped ? `, and Corabase could not take them out of this dump: ${attver.skipped}` : "";
    const atLeast = attver?.serverVersion ? `at least ${attver.serverVersion}` : "at least the server's minor version";

    return `${older}: it wrote pg_attver column options, which this database refuses${skipped}. `
        + `Upgrade the PostgreSQL client tools to ${atLeast} (check with \`pg_dump --version\`), then pull again.`;
}

/**
 * The line a pull prints when it took `pg_attver` out of the dump: the copy is
 * whole, but the local pg_dump is older than the source server, which is what
 * to fix. Null when nothing was taken out.
 */
export function attverNotice(attver: AttverStrip): string | null {
    if (attver.entries === 0) return null;
    const older = attver.dumpVersion && attver.serverVersion
        ? `Your pg_dump (${attver.dumpVersion}) is older than the server it dumped from (${attver.serverVersion})`
        : "Your pg_dump is older than the server it dumped from";
    const atLeast = attver.serverVersion ? `at least ${attver.serverVersion}` : "at least the server's minor version";

    return `${older}: its dump carried pg_attver column options this database would refuse, so they were taken `
        + `out of ${attver.entries} table(s) before restoring. Upgrading the PostgreSQL client tools to ${atLeast} is the supported fix.`;
}

/** The PostgreSQL major that added `transaction_timeout`, and whose pg_dump began writing `SET transaction_timeout = 0;`. */
const TRANSACTION_TIMEOUT_SINCE = 17;

/** pg_restore's line for an error, whatever caused it. */
const RESTORE_ERROR_LINE = /^pg_restore: error: /;

/** What a server older than 17 answers `SET transaction_timeout`: pg_restore's line for it, word for word. */
const TRANSACTION_TIMEOUT_REFUSED_LINE =
    /^pg_restore: error: could not execute query: ERROR: {2}unrecognized configuration parameter "transaction_timeout"$/;

/** The statement pg_restore names after that error. */
const TRANSACTION_TIMEOUT_COMMAND_LINE = /^Command was: SET transaction_timeout = \d+;$/;

/**
 * How many errors pg_restore reported when every one of them was the target
 * refusing the dump's `SET transaction_timeout`, or null when any was
 * anything else.
 *
 * Strict on purpose, because whatever it accepts is reported as a complete
 * copy: its summary ("errors ignored on restore: N") must be there, and N must
 * be exactly the number of errors it printed, each of them that refusal and
 * each naming that statement. An error it cannot read is never called harmless.
 */
function onlyTransactionTimeoutRefused(stderr: string): number | null {
    const ignored = /errors ignored on restore: (\d+)/.exec(stderr);
    if (!ignored) return null;
    const count = Number(ignored[1]);
    const lines = stderr.split(/\r?\n/).map((line) => line.trimEnd());
    const errors = lines.filter((line) => RESTORE_ERROR_LINE.test(line));
    const commands = lines.filter((line) => line.startsWith("Command was: "));
    if (count === 0 || errors.length !== count || commands.length !== count) return null;
    const allRefusals = errors.every((line) => TRANSACTION_TIMEOUT_REFUSED_LINE.test(line))
        && commands.every((line) => TRANSACTION_TIMEOUT_COMMAND_LINE.test(line));

    return allRefusals ? count : null;
}

/**
 * The line a pull prints when the only errors pg_restore reported were the
 * target refusing `SET transaction_timeout`: pg_restore has already printed
 * them, and this says they cost nothing.
 */
function transactionTimeoutNotice(targetMajor: number, errors: number): string {
    const which = errors === 1 ? "The error above is" : `The ${errors} errors above are`;

    return `${which} the local PostgreSQL ${targetMajor} refusing the \`SET transaction_timeout = 0\` a pg_dump `
        + `${TRANSACTION_TIMEOUT_SINCE} or newer writes at the top of every dump: that setting does not exist before `
        + `PostgreSQL ${TRANSACTION_TIMEOUT_SINCE}, nothing else failed, and the copy is complete.`;
}

/** How {@link restoreCopy} ended. */
export interface RestoreOutcome extends RestoreRunOutcome {
    /** Whether the local database was emptied first. False means it is exactly as it was. */
    cleared: boolean;
}

/**
 * The local schemas a pull empties before it restores: every one of the local
 * database's own for a whole-database pull, and those it copies for a
 * `--schema` pull. `pg_catalog`, `information_schema` and the `pg_*` internals
 * never — see {@link provisionableSchemas}.
 */
export function schemasToClear(present: readonly { schema: string }[], planned: readonly string[]): string[] {
    const local = provisionableSchemas(present);

    return planned.length === 0 ? local : local.filter((schema) => planned.includes(schema));
}

/**
 * The statements that empty those schemas, in one transaction.
 *
 * `CASCADE`, which `pg_restore --clean` never uses: a table the source lacks —
 * `rebase.atlas_schema_revisions` from `corabase db migrate`, a collection added
 * locally that references a pulled table — is exactly what blocked its plain
 * `DROP SCHEMA` and `DROP TABLE`. `public` is put back empty, with the access
 * every role has to it by default, because a dump does not create a default
 * `public` and every table in it would otherwise have nowhere to go.
 */
export function clearStatements(schemas: readonly string[]): string[] {
    const statements = schemas.map((schema) => `DROP SCHEMA IF EXISTS ${quoteIdentifier(schema)} CASCADE`);
    if (schemas.includes("public")) statements.push("CREATE SCHEMA public", "GRANT USAGE ON SCHEMA public TO PUBLIC");

    return statements;
}

/**
 * How long emptying the local database waits for a lock before giving up.
 *
 * A `corabase dev` serving from the database holds connections, and one inside
 * a transaction would otherwise make the pull hang without a word.
 */
const CLEAR_LOCK_TIMEOUT = "15s";

/**
 * How long one statement of {@link restoreCopy}'s may take before the pull
 * stops waiting on the database: twice the short bound, 30s. It has to stay
 * above {@link CLEAR_LOCK_TIMEOUT}, so that a lock the clear waits on is
 * reported as the lock it is (`55P03`, "stop `corabase dev`"). This bound is for
 * a database that answers nothing at all.
 */
const CLEAR_QUERY_TIMEOUT_MS = 2 * LOCAL_QUERY_TIMEOUT_MS;

/**
 * The one encoding the managed database restores a dump in.
 *
 * pg_restore starts every restore with the dump's own `SET client_encoding`.
 * PGlite cannot convert. Sent `SET client_encoding = 'LATIN1'`, its daemon
 * closed the connection and then answered nobody, on that connection or any
 * later one, until `corabase db stop`. A pull from a LATIN1 database had
 * already emptied the local one by then. Every statement after the SET failed
 * on "no connection to the server".
 */
const MANAGED_ENCODING = "UTF8";

/**
 * Why the local database cannot take a dump written in `encoding`, or null
 * when it can.
 *
 * Only the managed database refuses one. A Postgres target converts any
 * encoding to its own as pg_restore writes, which is how a LATIN1 source has
 * always pulled into Postgres in Docker. `encoding` is what
 * {@link archiveEncoding} read from the dump's ENCODING entry. Null means the
 * dump could not be read, and pg_restore is left to say what it makes of it,
 * as before. {@link restoreCopy} asks this before it empties anything, so the
 * outcome says the database is as it was.
 */
export function encodingRefusal(engine: PullTargetEngine, encoding: string | null): RestoreOutcome | null {
    if (engine !== "pglite" || encoding === null) return null;
    if (encoding.replace(/[-_]/g, "").toUpperCase() === MANAGED_ENCODING) return null;

    return {
        cleared: false,
        started: false,
        failure: `The managed development database cannot take this dump: pg_dump wrote it in the ${encoding} encoding `
            + "(the source database's, unless PGCLIENTENCODING named another), and PGlite restores UTF8 only. "
            + `The \`SET client_encoding = '${encoding}'\` a restore starts with leaves it answering nobody.`,
        advice: "Pull into Postgres in Docker instead, which converts it: `corabase db pull --docker` with the same --from. "
            + "Or set DATABASE_URL in .env to a Postgres you run, and pull into that."
    };
}

/** Why emptying the local database failed, in the reader's terms, and what fixes it. */
function clearFailure(error: unknown): RestoreOutcome {
    const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
    const reason = errorText(error);
    const advice = code === "55P03"
        ? "Something holds a lock on it — usually `corabase dev` serving from it. Stop that, then pull again."
        : code === "42501"
            ? "This connection may not drop those schemas. Connect as the role that owns them — the one "
                + "that created them — and pull with that."
            : "Fix what the error names; pulling again before that repeats it.";

    return {
        cleared: false,
        started: false,
        failure: `Could not empty the local database before restoring: ${reason}`,
        advice
    };
}

/**
 * Replace the local database's contents with a dump: empty the schemas it
 * holds, then `pg_restore` into them.
 *
 * Only ever `plan.target`, the local development database the command
 * resolved — the pull's one destination, which no flag can change. Emptying it
 * is one transaction: if any schema cannot be dropped, none is, nothing is
 * restored, and the database is as it was.
 *
 * On the managed database the dump must be one {@link dumpSource} took for it,
 * with its rows as INSERTs, and written in UTF8: a COPY, or any other
 * encoding, would leave the daemon answering nobody, so either is refused
 * before anything is emptied. And afterwards its one session —
 * every connection's — is given back its own settings: pg_restore leaves
 * `search_path` empty and `row_security` off behind it, which a running
 * `corabase dev` would otherwise query under.
 */
export async function restoreCopy(plan: PullPlan, dumpFile: string): Promise<RestoreOutcome> {
    // Read from the dump, which is not the database: an encoding the managed
    // database cannot take is refused while the database is still as it was.
    const encoding = archiveEncoding(dumpFile);
    const { Client } = await import("pg");
    // Bounded, because a wedged managed database accepts the socket and then
    // never answers (see local-timeouts.ts).
    const client = new Client({
        connectionString: plan.target,
        connectionTimeoutMillis: LOCAL_CONNECT_TIMEOUT_MS,
        query_timeout: CLEAR_QUERY_TIMEOUT_MS
    });
    client.on("error", () => undefined);
    let engine: PullTargetEngine;
    let targetMajor: number | null;
    // ROLLBACK only once BEGIN has been sent. Before that there is nothing to
    // roll back, and after a statement that timed out a ROLLBACK only waits
    // out a second bound.
    let begun = false;
    try {
        await client.connect();
        const version = (await client.query<{ version: string }>("SELECT version() AS version")).rows[0]?.version ?? "";
        engine = engineOf(version);
        targetMajor = majorVersionOf(version);
        if (engine === "pglite" && plan.targetEngine !== "pglite") {
            return {
                cleared: false,
                started: false,
                failure: "The managed development database cannot take this dump: its rows are COPY data, which PGlite's socket server cannot receive.",
                advice: "Pull into Postgres in Docker instead: `corabase db pull --docker`."
            };
        }
        const refused = encodingRefusal(engine, encoding);
        if (refused) return refused;
        const { rows } = await client.query<{ schema: string }>("SELECT nspname AS \"schema\" FROM pg_namespace");
        begun = true;
        await client.query("BEGIN");
        await client.query(`SET LOCAL lock_timeout = '${CLEAR_LOCK_TIMEOUT}'`);
        for (const statement of clearStatements(schemasToClear(rows, plan.schemas))) await client.query(statement);
        await client.query("COMMIT");
    } catch (error) {
        if (begun) await client.query("ROLLBACK").catch(() => undefined);
        return clearFailure(error);
    } finally {
        await client.end().catch(() => undefined);
    }

    // A pg_dump older than the source server's minor writes its `pg_attver`
    // attribute options, which the target may refuse — see attver.ts. A dump
    // it could not edit is restored as it is; if the target then refuses the
    // key, the advice says why (`restoreOutcome`).
    const attver = stripAttverFromArchive(dumpFile);

    // stderr is shown as it arrives and kept, for the count in its summary
    // line. Not rejected: every way this ends is judged by `restoreOutcome`.
    const run = await execa("pg_restore", restoreArgs(plan, dumpFile), {
        env: restoreEnv(plan),
        stdin: "ignore",
        stdout: "inherit",
        stderr: ["pipe", "inherit"],
        reject: false
    });

    if (engine === "pglite") await resetSharedSession(plan.target);

    const outcome = restoreOutcome(run, engine, attver, targetMajor);
    const notice = [attverNotice(attver), outcome.notice].filter((line) => line).join(" ");

    return { cleared: true, ...outcome, ...(notice ? { notice } : {}) };
}

/**
 * Put the managed database's one session back to its own settings.
 *
 * `RESET ALL` and `DEALLOCATE ALL`, not `DISCARD ALL`: the session is every
 * connection's, and `DISCARD` would also drop the `LISTEN` a running
 * `corabase dev`'s realtime holds on it. The same pair the backup service runs
 * after its tools (`resetSharedSession` in server-postgres' backup-service). Best effort: a daemon that cannot take this cannot take the
 * re-grant that follows either, and that step reports it.
 */
async function resetSharedSession(target: string): Promise<void> {
    const { Client } = await import("pg");
    const client = new Client({
        connectionString: target,
        connectionTimeoutMillis: LOCAL_CONNECT_TIMEOUT_MS,
        query_timeout: LOCAL_QUERY_TIMEOUT_MS
    });
    client.on("error", () => undefined);
    try {
        await client.connect();
        await client.query("RESET ALL");
        await client.query("DEALLOCATE ALL");
    } catch {
        // Reported by the next step that connects; see above.
    } finally {
        await client.end().catch(() => undefined);
    }
}

/**
 * The lines that report a failed restore: what failed, what state the local
 * database is in now, and what to do. Plain text, for the caller to colour.
 */
export function describeRestoreFailure(outcome: RestoreOutcome, source: string): string[] {
    const state = outcome.started
        ? `The local database holds an incomplete copy of ${source}.`
        : outcome.cleared
            ? "The local database was emptied, and nothing was restored into it."
            : "Nothing was restored, and the local database is as it was.";

    return [outcome.failure ?? "The restore did not complete.", state, ...(outcome.advice ? [outcome.advice] : [])];
}
