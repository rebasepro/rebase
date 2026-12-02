/**
 * Read the catalogs into a {@link DbSnapshot}.
 *
 * This is the only part of the tool that talks to a database, and it is written
 * on the assumption that it will be pointed at production by someone who has
 * never heard of us. So:
 *
 *   - The work runs inside `BEGIN READ ONLY`. Not as a convention — as a
 *     guarantee, so that a bug here cannot write.
 *   - `statement_timeout` is set (`SET LOCAL`) before anything else runs, so a
 *     scan of a large catalog cannot pin a connection.
 *   - Nothing is set for the session. The session may be shared — Corabase's
 *     managed dev database, a transaction-mode pooler — and must be left as
 *     it was found.
 *   - Privileges are read from `pg_class.relacl` via `aclexplode`, not from
 *     `information_schema.role_table_grants`. The information_schema views only
 *     show grants involving roles the caller is a member of, so a non-superuser
 *     scanning a Supabase database would not see the grants to `anon` at all —
 *     it would report a clean bill of health on a wide-open table.
 *   - Every optional query is guarded: a server that lacks a catalog degrades
 *     that one fact, not the whole scan.
 */
import type { Client, ClientConfig } from "pg";

import { parseKeywordConnectionString } from "./redact";
import type {
    DbColumn,
    DbForeignKey,
    DbGrant,
    DbPolicy,
    DbRelation,
    DbRole,
    DbRoutine,
    DbSnapshot,
    DbView,
    PolicyCommand,
    PgRelationKind
} from "./types";
import { DEFAULT_CORABASE_REQUEST_ROLE, LEGACY_CORABASE_REQUEST_ROLE } from "./types";

export interface ConnectOptions {
    connectionString: string;
    /** Explicit schema allowlist. Default: every non-system schema. */
    schemas?: string[];
    /** Default 15000. Applied as statement_timeout. */
    statementTimeoutMs?: number;
    /**
     * Roles an untrusted caller arrives as, named by whoever runs the scan.
     *
     * Added to {@link CANDIDATE_EXPOSED_ROLES} rather than replacing it: a
     * union can only widen what the checks consider, and for a security scanner
     * the safe direction of a wrong guess is more findings, not fewer.
     */
    roles?: string[];
    /**
     * The role(s) a Corabase app on this database runs requests as, when it is
     * not `cora_user` (`rls.requestRole` / `CORABASE_RLS_REQUEST_ROLE`).
     * Replaces `cora_user` in {@link CANDIDATE_EXPOSED_ROLES} and in the
     * checks that treat Corabase's request role specially. Without it, the roles
     * the database recorded in `corabase.schema_meta` are used, then
     * `cora_user`.
     */
    requestRoles?: string[];
}

/**
 * Facts about *the scan* rather than about the database.
 *
 * `Finding`/`DbSnapshot` have nowhere to put these, and the report needs both:
 * a TLS downgrade must be disclosed, and "we skipped 11 schemas" is the
 * difference between a clean result and a misleading one.
 */
export interface IntrospectDiagnostics {
    /**
     * True when the server demanded TLS, presented a certificate this machine
     * could not verify, and the scan retried with verification off. Common with
     * managed Postgres behind a pooler — and never done silently.
     */
    tlsVerificationDisabled: boolean;
    /** Schemas that exist but were not scanned, with why. */
    excludedSchemas: { schema: string; reason: "system" | "platform" | "not-requested" }[];
    /** Catalog queries that failed and the fact they cost us. */
    degraded: { what: string; error: string }[];
    /**
     * Roles holding DML on scanned tables that the scan does not treat as
     * exposed, and cannot explain as trusted.
     *
     * The exposed-role set is a list of names this tool happens to know
     * ({@link CANDIDATE_EXPOSED_ROLES}). A database served by a role under any
     * other name — `app_user`, `api`, `hasura` — matches nothing, every check
     * gates on a grant to an exposed role, and the run prints "No findings" on
     * a wide-open database. That is a false negative, which is the one failure
     * mode a security scanner must not have quietly.
     *
     * So: anything that holds DML and is neither recognised nor demonstrably
     * privileged is reported, with the `--role` flag as the fix. The scan still
     * cannot know whether such a role is reachable — but it can refuse to
     * imply that it looked.
     */
    unrecognizedGrantees: string[];
    /**
     * The connecting role, when it is not privileged and was therefore added to
     * the exposed set. Disclosed rather than silent: it changes which findings
     * appear, so a reader comparing two runs has to be able to see it.
     */
    scanningAsExposedRole?: string | null;
}

export interface IntrospectResult {
    snapshot: DbSnapshot;
    diagnostics: IntrospectDiagnostics;
}

/**
 * A `--role` that is not in `pg_roles`.
 *
 * Same reasoning as an unknown `--skip` id: a typo here does not widen the scan
 * and get noticed, it *narrows* it silently. `exposedRolesFor` drops the name,
 * every check that gates on a grant to an exposed role stops matching, and the
 * run prints "No findings" on a database nobody looked at properly. So it is an
 * error, not a warning.
 */
export class UnknownRoleError extends Error {
    readonly roles: string[];

    constructor(roles: string[]) {
        super(`Unknown role${roles.length === 1 ? "" : "s"}: ${roles.join(", ")}.`);
        this.name = "UnknownRoleError";
        this.roles = roles;
    }
}

/**
 * A `--schema` that is not in `pg_namespace`.
 *
 * The same failure as an unknown `--role`, and worse: a typo such as
 * `--schema pubic`, or `--schema Public` for a schema named `public`, scanned
 * nothing at all. Zero tables, "No findings", exit 0, for as long as the typo
 * sat in a CI job. A name that matches nothing only ever narrows the scan, so
 * it is an error.
 */
export class UnknownSchemaError extends Error {
    readonly schemas: string[];

    constructor(schemas: string[]) {
        super(`Unknown schema${schemas.length === 1 ? "" : "s"}: ${schemas.join(", ")}.`);
        this.name = "UnknownSchemaError";
        this.schemas = schemas;
    }
}

const SYSTEM_SCHEMAS = ["pg_catalog", "information_schema", "pg_toast"];

/**
 * Schemas owned by the platform rather than by the person running the scan.
 *
 * Excluding these is the single biggest signal decision in the tool. Supabase's
 * `auth` and `storage` schemas contain dozens of tables with grants and no RLS
 * by design; a scan that reports forty findings inside them buries the one
 * finding in `public` that actually matters, and the reader concludes the tool
 * is wrong. They are still scannable — `--schema auth` opts back in.
 *
 * `corabase` (the tables in `cora` in 0.40 and 0.41, `rebase` before) is deliberately NOT on this list, though it is as much "ours" as
 * `auth` is Supabase's. It held refresh-token hashes, TOTP secrets and API-key
 * rows with RLS off and full DML granted to `cora_user` — the exact shape
 * `rls-disabled` exists to catch — and this exclusion is why no scan ever said
 * so. Those grants are revoked at creation now (`revokeInternalTableSql`), so
 * scanning the schema is quiet; if a new internal table ships without its
 * revoke, `pnpm rls:check` fails instead of a reviewer having to notice. The
 * checks all gate on a grant to a reachable role, so an unexposed table still
 * produces nothing.
 */
const PLATFORM_SCHEMAS = [
    // Supabase
    "auth", "storage", "realtime", "_realtime", "vault", "extensions",
    "graphql", "graphql_public", "supabase_functions", "supabase_migrations",
    "net", "cron", "pgsodium", "pgsodium_masks",
    // Corabase
    "drizzle"
];

const RELATION_KINDS: Record<string, PgRelationKind> = {
    r: "table",
    p: "partitioned_table",
    v: "view",
    m: "materialized_view",
    f: "foreign_table"
};

const SCANNED_RELKINDS = ["r", "p", "v", "m", "f"];

/**
 * Roles an untrusted request plausibly arrives as. `service_role` is the
 * trusted bypass.
 *
 * These are recognised *by name*, which is the one place this tool is not
 * framework-agnostic: it knows Supabase's pair, PostgREST's `web_anon` and
 * Corabase's request role — `cora_user`, or the role(s) `--request-role` or
 * `corabase.schema_meta` name (see {@link resolveRequestRoles}), which
 * {@link exposedRolesFor} adds — and nothing else. Every check gates on a grant to an
 * exposed role, so a database served by `app_user` used to scan clean no
 * matter how open it was.
 *
 * Two things close that hole, and neither is a guess about your schema:
 * `--role` names the role explicitly, and `unrecognizedGranteesFor` reports
 * write-holding roles that matched nothing here, so an unrecognised setup
 * produces a caveat instead of a green checkmark.
 */
const CANDIDATE_EXPOSED_ROLES = ["anon", "authenticated", "web_anon"];

/**
 * Which roles are this database's Corabase request roles: the ones named with
 * `--request-role`, else the ones a Corabase boot recorded in
 * `corabase.schema_meta` (a comma-separated `request_roles` value, with the
 * `legacy_request_roles` a 0.40 boot moved off), else `cora_user` and the
 * pre-0.40 default `rebase_user`.
 */
export function resolveRequestRoles(explicit: string[] | undefined, recorded: string | null | undefined): string[] {
    if (explicit && explicit.length > 0) return [...new Set(explicit)];
    const fromDatabase = (recorded ?? "").split(",").map((r) => r.trim()).filter(Boolean);
    if (fromDatabase.length > 0) return [...new Set(fromDatabase)];
    return [DEFAULT_CORABASE_REQUEST_ROLE, LEGACY_CORABASE_REQUEST_ROLE];
}

/**
 * The request roles a Corabase boot recorded here, or null. Two reads, because a
 * table that does not exist cannot be named in the same statement that checks
 * for it; and the value is read only when the scanning role may, so a scan as
 * an unprivileged role is not marked degraded for a table it was never meant
 * to see.
 */
async function readRecordedRequestRoles(db: Reader, allSchemas: string[]): Promise<string | null> {
    const schema = frameworkSchemaOf(allSchemas);
    if (!schema) return null;
    const [present] = await db.query<{ readable: boolean | null }>(
        "recorded request roles",
        // The oid form: NULL for a table that is not there, where the text
        // form would raise.
        `SELECT has_table_privilege(to_regclass('${schema}.schema_meta'), 'SELECT') AS readable`
    );
    if (present?.readable !== true) return null;
    // `legacy_request_roles`: the roles a 0.40 boot moved requests off, which
    // keep their grants for processes of the previous release — still exposed.
    const [row] = await db.query<{ value: string | null }>(
        "recorded request roles",
        `SELECT string_agg(value, ',' ORDER BY key DESC) AS value FROM ${schema}.schema_meta ` +
        "WHERE key IN ('request_roles', 'legacy_request_roles') AND value <> ''"
    );
    return row?.value ?? null;
}

/**
 * The schema a Corabase database keeps its helpers in: `cora` from 0.40,
 * `rebase` on a database no 0.40 boot has moved yet. (After the move `rebase`
 * is the compatibility schema, beside `cora`.)
 */
export function frameworkSchemaOf(allSchemas: readonly string[]): "cora" | "rebase" | undefined {
    if (allSchemas.includes("cora")) return "cora";
    if (allSchemas.includes("rebase")) return "rebase";
    return undefined;
}

export async function introspect(opts: ConnectOptions): Promise<DbSnapshot> {
    return (await introspectWithDiagnostics(opts)).snapshot;
}

export async function introspectWithDiagnostics(opts: ConnectOptions): Promise<IntrospectResult> {
    const diagnostics: IntrospectDiagnostics = {
        tlsVerificationDisabled: false,
        excludedSchemas: [],
        degraded: [],
        unrecognizedGrantees: []
    };

    const { client, tlsVerificationDisabled } = await connect(opts.connectionString);
    diagnostics.tlsVerificationDisabled = tlsVerificationDisabled;

    try {
        const timeout = Math.max(1000, Math.floor(opts.statementTimeoutMs ?? 15000));
        const begin = beginReadOnly(client, timeout);
        await begin();

        try {
            const snapshot = await readSnapshot(reader(client, diagnostics, begin), opts, diagnostics);
            await client.query("COMMIT");
            return { snapshot, diagnostics };
        } catch (error) {
            await client.query("ROLLBACK").catch(() => undefined);
            throw error;
        }
    } finally {
        await client.end().catch(() => undefined);
    }
}

// ---------------------------------------------------------------------------
// Connecting
// ---------------------------------------------------------------------------

type SslOption = false | { rejectUnauthorized: boolean };

/**
 * libpq keywords this tool can express as `pg` `Client` options.
 *
 * The list is an allowlist rather than a "map what we know and drop the rest",
 * because every keyword left out changes where the connection goes or how it is
 * verified: dropping `sslrootcert` would connect with weaker verification than
 * was asked for, and dropping `hostaddr` would connect to a different machine.
 * Silently doing either in a security scanner is worse than refusing.
 */
const SUPPORTED_KEYWORDS = new Set([
    "host",
    "port",
    "dbname",
    "user",
    "password",
    "sslmode",
    "application_name",
    "connect_timeout",
    "options"
]);

/**
 * The keywords in a libpq keyword string that this tool cannot honour, in the
 * order they were written. Empty for a URL, and empty for a keyword string it
 * can translate in full.
 */
export function unsupportedConnectionKeywords(connectionString: string): string[] {
    const keywords = parseKeywordConnectionString(connectionString);
    if (!keywords) return [];

    return [...keywords.keys()].filter((keyword) => !SUPPORTED_KEYWORDS.has(keyword));
}

/**
 * `Client` options for a libpq keyword string. Throws on a keyword it cannot
 * honour. Exported for the test that pins the translation: getting `host` or
 * `port` wrong here sends a production scan somewhere nobody asked for, and the
 * failure would still be reported against the host the user typed.
 */
export function clientConfigFromKeywords(keywords: Map<string, string>): ClientConfig {
    const unsupported = [...keywords.keys()].filter((keyword) => !SUPPORTED_KEYWORDS.has(keyword));
    if (unsupported.length > 0) {
        throw new Error(
            `Unsupported connection keyword${unsupported.length === 1 ? "" : "s"}: ${unsupported.join(", ")}. Use a postgresql:// URL instead.`
        );
    }

    const port = keywords.has("port") ? Number.parseInt(keywords.get("port")!, 10) : NaN;
    const timeoutSeconds = keywords.has("connect_timeout")
        ? Number.parseInt(keywords.get("connect_timeout")!, 10)
        : NaN;

    const config: ClientConfig = {
        host: keywords.get("host") ?? "localhost",
        database: keywords.get("dbname"),
        user: keywords.get("user"),
        password: keywords.get("password"),
        application_name: keywords.get("application_name"),
        options: keywords.get("options")
    };
    if (Number.isFinite(port)) config.port = port;
    if (Number.isFinite(timeoutSeconds)) config.connectionTimeoutMillis = timeoutSeconds * 1000;

    return config;
}

/**
 * The TLS postures to try, in order, for an `sslmode`. Each entry says whether
 * certificate verification had to be given up to get there.
 */
export function connectionAttempts(sslmode: string | undefined): { ssl: SslOption; downgraded: boolean }[] {
    switch (sslmode) {
        case "disable":
            return [{ ssl: false, downgraded: false }];
        case "require":
        case "no-verify":
            // libpq's `require` encrypts without verifying. Honouring that is not
            // a downgrade — it is what the connection string asked for.
            return [{ ssl: { rejectUnauthorized: false }, downgraded: false }];
        case "verify-ca":
        case "verify-full":
            // An explicit request to verify is never quietly relaxed.
            return [{ ssl: { rejectUnauthorized: true }, downgraded: false }];
        case "allow":
            // libpq's `allow`: plaintext, and TLS only if the server insists.
            return [
                { ssl: false, downgraded: false },
                { ssl: { rejectUnauthorized: false }, downgraded: false }
            ];
        default:
            // libpq's default, `prefer`: TLS first, plaintext only when the
            // server will not do TLS at all. Plaintext used to come first, so a
            // server that accepts both was scanned in cleartext. Verification is
            // tried before it is given up, and giving it up is reported.
            return [
                { ssl: { rejectUnauthorized: true }, downgraded: false },
                { ssl: { rejectUnauthorized: false }, downgraded: true },
                { ssl: false, downgraded: false }
            ];
    }
}

/**
 * Connect, negotiating TLS the way libpq would.
 *
 * `pg` lets the connection string override an explicit `ssl` option, so the
 * `sslmode` parameter is read and removed before the attempts are built —
 * otherwise the retry would silently reuse the setting that just failed.
 *
 * `pg` also cannot read the libpq keyword form (`host=… dbname=…`) at all — it
 * would connect to the default host and then report the failure against the
 * host the user *did* name, which is the worst of both. So that form is
 * translated into explicit `Client` options here, or refused.
 */
async function connect(connectionString: string): Promise<{ client: Client; tlsVerificationDisabled: boolean }> {
    const keywords = parseKeywordConnectionString(connectionString);
    const sslmode = keywords ? keywords.get("sslmode")?.toLowerCase() : readParam(connectionString, "sslmode");
    const base: ClientConfig = keywords
        ? clientConfigFromKeywords(keywords)
        : { connectionString: stripParam(connectionString, "sslmode") };

    const attempts = connectionAttempts(sslmode);
    // Loaded here rather than at the top of the module, so a caller that reads
    // the catalog through its own connection ({@link introspectWith}) can import
    // the checks without a Postgres client installed beside them.
    const { Client: PgClient } = await import("pg");

    let lastError: unknown;
    for (const attempt of attempts) {
        const client = new PgClient({ ...base, ssl: attempt.ssl });
        try {
            await client.connect();
            return { client, tlsVerificationDisabled: attempt.downgraded };
        } catch (error) {
            lastError = error;
            await client.end().catch(() => undefined);
            if (!isTlsNegotiationError(error)) throw error;
        }
    }

    throw lastError;
}

/** Errors that mean "try a different TLS posture", as opposed to a real failure. */
function isTlsNegotiationError(error: unknown): boolean {
    const err = error as { code?: string; message?: string };
    const code = String(err?.code ?? "");
    const message = String(err?.message ?? "");

    if (
        [
            "DEPTH_ZERO_SELF_SIGNED_CERT",
            "SELF_SIGNED_CERT_IN_CHAIN",
            "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
            "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
            "CERT_HAS_EXPIRED",
            "ERR_TLS_CERT_ALTNAME_INVALID"
        ].includes(code)
    ) {
        return true;
    }

    return /SSL|TLS|certificate|self.signed|pg_hba\.conf entry .*SSL|sslmode/i.test(message);
}

function readParam(connectionString: string, name: string): string | undefined {
    const match = new RegExp(`[?&]${name}=([^&]*)`, "i").exec(connectionString);
    return match ? decodeURIComponent(match[1]).toLowerCase() : undefined;
}

function stripParam(connectionString: string, name: string): string {
    return connectionString
        .replace(new RegExp(`([?&])${name}=[^&]*&?`, "gi"), "$1")
        .replace(/[?&]$/, "");
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

export interface Reader {
    query<R extends Record<string, unknown>>(
        what: string,
        text: string,
        values?: unknown[]
    ): Promise<R[]>;
}

/**
 * Open the scan's read-only transaction, with its statement timeout.
 *
 * Both are set for the transaction only — `BEGIN READ ONLY` and `SET LOCAL` —
 * never for the session. The session may not be ours: Corabase's managed
 * development database serves every client on ONE shared PGlite session, and
 * a session-level `default_transaction_read_only = on` left there made the
 * running dev backend, `db push` and sign-up fail every write with "cannot
 * execute … in a read-only transaction" until `cora db stop`. A pooler in
 * transaction mode hands a session to the next client the same way.
 */
function beginReadOnly(client: Client, timeoutMs: number): () => Promise<void> {
    return async () => {
        await client.query("BEGIN READ ONLY");
        await client.query(`SET LOCAL statement_timeout = ${timeoutMs}`);
    };
}

function reader(client: Client, diagnostics: IntrospectDiagnostics, begin: () => Promise<void>): Reader {
    return {
        async query(what, text, values) {
            try {
                const result = await client.query(text, values);
                return result.rows;
            } catch (error) {
                // One catalog we could not read is a degraded fact, not a failed
                // scan — a server missing `pg_policies` should still tell us
                // which tables have RLS off.
                diagnostics.degraded.push({
                    what,
                    error: error instanceof Error ? error.message : String(error)
                });
                await client.query("ROLLBACK").catch(() => undefined);
                await begin().catch(() => undefined);
                return [];
            }
        }
    };
}

/** Run one catalog query, returning its rows. What {@link introspectWith} reads through. */
export type SnapshotQuery = (text: string, values?: unknown[]) => Promise<Record<string, unknown>[]>;

/**
 * Read the snapshot through a connection the caller already holds — a server's
 * own pool, an in-process database — rather than one this tool opens.
 *
 * The caller's connection is the caller's: no transaction is opened and
 * nothing is set on it, so read-only-ness and the statement timeout are its
 * concern. A catalog query that fails degrades that one fact, as it does for
 * {@link introspect}.
 */
export async function introspectWith(
    query: SnapshotQuery,
    opts: Omit<ConnectOptions, "connectionString" | "statementTimeoutMs"> = {}
): Promise<IntrospectResult> {
    const diagnostics: IntrospectDiagnostics = {
        tlsVerificationDisabled: false,
        excludedSchemas: [],
        degraded: [],
        unrecognizedGrantees: []
    };
    const db: Reader = {
        async query<R extends Record<string, unknown>>(what: string, text: string, values?: unknown[]): Promise<R[]> {
            try {
                // The rows are the catalog's, read by the queries this module
                // writes; `R` names the columns each of those selects.
                return (await query(text, values)) as R[];
            } catch (error) {
                diagnostics.degraded.push({ what, error: error instanceof Error ? error.message : String(error) });
                return [];
            }
        }
    };
    const snapshot = await readSnapshot(db, { connectionString: "", ...opts }, diagnostics);
    return { snapshot, diagnostics };
}

async function readSnapshot(
    db: Reader,
    opts: ConnectOptions,
    diagnostics: IntrospectDiagnostics
): Promise<DbSnapshot> {
    const [server] = await db.query<{
        version_num: string | number;
        version: string;
        role_name: string;
        is_super: boolean | null;
        bypass_rls: boolean | null;
    }>(
        "server version and current role",
        `SELECT current_setting('server_version_num') AS version_num,
                current_setting('server_version')     AS version,
                current_user                          AS role_name,
                (SELECT rolsuper      FROM pg_roles WHERE rolname = current_user) AS is_super,
                (SELECT rolbypassrls  FROM pg_roles WHERE rolname = current_user) AS bypass_rls`
    );

    const serverVersionNum = Number(server?.version_num ?? 0);
    const serverVersion = String(server?.version ?? "unknown");
    const currentRole = String(server?.role_name ?? "unknown");

    const allSchemas = (
        await db.query<{ nspname: string }>(
            "schema list",
            "SELECT nspname FROM pg_namespace ORDER BY nspname"
        )
    ).map((r) => r.nspname);

    const schemas = selectSchemas(allSchemas, opts.schemas, diagnostics);

    const roles = await readRoles(db);
    assertRolesExist(roles, [...(opts.roles ?? []), ...(opts.requestRoles ?? [])], diagnostics);
    const requestRoles = resolveRequestRoles(opts.requestRoles, await readRecordedRequestRoles(db, allSchemas));

    const relations = await readRelations(db, schemas);
    const policies = await readPolicies(db, schemas);
    const grants = await readGrants(db, schemas);
    const schemaUsage = await readSchemaUsage(db, diagnostics);
    const views = await readViews(db, schemas, serverVersionNum);
    const foreignKeys = await readForeignKeys(db, schemas);
    const routines = await readRoutines(db, schemas);
    // The relations scanned views and foreign keys point at in schemas the scan
    // does not cover. Checks reach them only through `relationAt`, and every
    // count and table-level check filters on `schemas`, so they widen what a
    // view or a junction table can be judged against without widening the scan.
    const referenced = await readReferencedRelations(db, outOfScopeReferences(relations, views, foreignKeys));

    const scannerIsPrivileged = isPrivileged(currentRole, server, roles, relations);

    // An unprivileged connecting role IS an exposed role for the purposes of
    // this scan: RLS constrains it, it holds whatever the API role holds, and
    // the overwhelmingly common way to run this tool without a superuser
    // password is to run it as the application's own role. Leaving it out meant
    // scanning as `app_user` on a table granted only to `app_user` reported
    // nothing at all. `scannerIsPrivileged` already gates the other direction:
    // a superuser or owner is not "exposed", it is the reason the caveat exists.
    const connectingRole = !scannerIsPrivileged && currentRole !== "unknown" ? currentRole : undefined;
    const exposedRoles = exposedRolesFor(roles, requestRoles, opts.roles, connectingRole);
    diagnostics.scanningAsExposedRole = connectingRole && exposedRoles.includes(connectingRole)
        ? connectingRole
        : null;
    diagnostics.unrecognizedGrantees = unrecognizedGranteesFor(
        grants,
        roles,
        relations,
        exposedRoles,
        currentRole
    );

    return {
        serverVersionNum,
        serverVersion,
        currentRole,
        scannerIsPrivileged,
        schemas,
        exposedRoles,
        requestRoles,
        platform: detectPlatform(allSchemas, roles),
        ...(frameworkSchemaOf(allSchemas) ? { frameworkSchema: frameworkSchemaOf(allSchemas) } : {}),
        relations: [...relations, ...referenced],
        policies,
        roles,
        grants,
        schemaUsage,
        views,
        foreignKeys,
        routines
    };
}

/**
 * Which of the database's schemas this scan covers.
 *
 * Exported for its own test: which schemas are in scope is a security decision,
 * not an implementation detail — a schema quietly added to
 * {@link PLATFORM_SCHEMAS} silently stops being checked.
 */
export function selectSchemas(
    all: string[],
    requested: string[] | undefined,
    diagnostics: IntrospectDiagnostics
): string[] {
    const isSystem = (s: string) =>
        SYSTEM_SCHEMAS.includes(s) || /^pg_temp(_\d+)?$/.test(s) || /^pg_toast_temp(_\d+)?$/.test(s);

    if (requested && requested.length > 0) {
        // Checked against the catalogue unless the catalogue could not be
        // read, where every name would look unknown and the refusal would send
        // the reader after their flag instead of the failed read.
        if (!diagnostics.degraded.some((entry) => entry.what === "schema list")) {
            const present = new Set(all);
            const unknown = [...new Set(requested.filter((schema) => !present.has(schema)))];
            if (unknown.length > 0) throw new UnknownSchemaError(unknown);
        }
        const wanted = new Set(requested);
        const kept: string[] = [];
        for (const schema of all) {
            if (wanted.has(schema)) kept.push(schema);
            else diagnostics.excludedSchemas.push({ schema, reason: "not-requested" });
        }
        return kept;
    }

    const kept: string[] = [];
    for (const schema of all) {
        if (isSystem(schema)) {
            diagnostics.excludedSchemas.push({ schema, reason: "system" });
            continue;
        }
        // `public` is never platform-internal, whatever it is named alongside.
        if (schema !== "public" && PLATFORM_SCHEMAS.includes(schema)) {
            diagnostics.excludedSchemas.push({ schema, reason: "platform" });
            continue;
        }
        kept.push(schema);
    }
    return kept;
}

async function readRoles(db: Reader): Promise<DbRole[]> {
    const rows = await db.query<{
        rolname: string;
        rolcanlogin: boolean;
        rolsuper: boolean;
        rolbypassrls: boolean | null;
    }>(
        "roles",
        "SELECT rolname, rolcanlogin, rolsuper, rolbypassrls FROM pg_roles ORDER BY rolname"
    );

    const edges = await db.query<{ role: string; member: string }>(
        "role memberships",
        `SELECT r.rolname AS role, m.rolname AS member
         FROM pg_auth_members am
         JOIN pg_roles r ON r.oid = am.roleid
         JOIN pg_roles m ON m.oid = am.member`
    );

    // Direct memberships, then a fixpoint. A grant to a role that `anon` inherits
    // is a grant to `anon`; a checker that compares grantee names literally
    // reports "clean" on exactly the databases whose owners took the most care.
    const direct = new Map<string, Set<string>>();
    for (const edge of edges) {
        if (!direct.has(edge.member)) direct.set(edge.member, new Set());
        direct.get(edge.member)!.add(edge.role);
    }

    const closure = new Map<string, Set<string>>();
    for (const role of rows) closure.set(role.rolname, new Set(direct.get(role.rolname) ?? []));

    let changed = true;
    while (changed) {
        changed = false;
        for (const [member, parents] of closure) {
            for (const parent of [...parents]) {
                for (const grandparent of closure.get(parent) ?? []) {
                    if (grandparent === member || parents.has(grandparent)) continue;
                    parents.add(grandparent);
                    changed = true;
                }
            }
        }
    }

    return rows.map((r) => ({
        name: r.rolname,
        canLogin: Boolean(r.rolcanlogin),
        superuser: Boolean(r.rolsuper),
        bypassRls: Boolean(r.rolbypassrls),
        memberOf: [...(closure.get(r.rolname) ?? [])].sort()
    }));
}

async function readRelations(db: Reader, schemas: string[]): Promise<DbRelation[]> {
    const rows = await db.query<RelationRow>(
        "relations",
        `SELECT n.nspname AS schema, c.relname AS name, c.relkind::text AS kind,
                pg_get_userbyid(c.relowner) AS owner,
                c.relrowsecurity      AS rls_enabled,
                c.relforcerowsecurity AS rls_forced,
                c.reltuples::float8   AS estimated_rows
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE c.relkind::text = ANY($2) AND n.nspname = ANY($1)
         ORDER BY n.nspname, c.relname`,
        [schemas, SCANNED_RELKINDS]
    );

    const columns = await readColumns(db, schemas);

    return rows.map((r) => toRelation(r, columns.get(`${r.schema}.${r.name}`) ?? []));
}

interface RelationRow extends Record<string, unknown> {
    schema: string;
    name: string;
    kind: string;
    owner: string;
    rls_enabled: boolean;
    rls_forced: boolean;
    estimated_rows: string | number;
}

function toRelation(r: RelationRow, columns: DbColumn[]): DbRelation {
    return {
        schema: r.schema,
        name: r.name,
        kind: RELATION_KINDS[r.kind] ?? "table",
        owner: r.owner,
        // Postgres reports these false for views; do not infer anything from it.
        rlsEnabled: Boolean(r.rls_enabled),
        rlsForced: Boolean(r.rls_forced),
        columns,
        estimatedRows: Number(r.estimated_rows ?? -1)
    };
}

/**
 * Relations a scanned view reads or a scanned foreign key points at that the
 * scan did not read, each named once.
 *
 * View dependencies are read across schemas on purpose, and foreign keys
 * always were — but a dependency on a relation that is not in the snapshot
 * resolves to nothing. `CREATE VIEW public.files AS SELECT * FROM
 * storage.objects`, granted to anon, produced no finding on a default scan
 * (which leaves `storage` out), and a junction table pointing at `auth.users`
 * was never considered.
 */
export function outOfScopeReferences(
    relations: DbRelation[],
    views: DbView[],
    foreignKeys: DbForeignKey[]
): { schema: string; name: string }[] {
    const key = (schema: string, name: string) => JSON.stringify([schema, name]);
    const known = new Set(relations.map((r) => key(r.schema, r.name)));
    const out = new Map<string, { schema: string; name: string }>();
    const add = (schema: string, name: string) => {
        const k = key(schema, name);
        if (!known.has(k) && !out.has(k)) out.set(k, { schema, name });
    };
    for (const view of views) for (const dep of view.dependsOn) add(dep.schema, dep.table);
    for (const fk of foreignKeys) add(fk.refSchema, fk.refTable);
    return [...out.values()];
}

/**
 * Read the relations {@link outOfScopeReferences} names. Columns are not read:
 * nothing judges a referenced relation by its columns, only by whether it has
 * row-level security.
 */
export async function readReferencedRelations(
    db: Reader,
    refs: { schema: string; name: string }[]
): Promise<DbRelation[]> {
    if (refs.length === 0) return [];
    const rows = await db.query<RelationRow>(
        "referenced relations",
        `SELECT n.nspname AS schema, c.relname AS name, c.relkind::text AS kind,
                pg_get_userbyid(c.relowner) AS owner,
                c.relrowsecurity      AS rls_enabled,
                c.relforcerowsecurity AS rls_forced,
                c.reltuples::float8   AS estimated_rows
         FROM unnest($1::text[], $2::text[]) AS ref(schema_name, rel_name)
         JOIN pg_namespace n ON n.nspname = ref.schema_name
         JOIN pg_class c ON c.relnamespace = n.oid AND c.relname = ref.rel_name
         WHERE c.relkind::text = ANY($3)`,
        [refs.map((r) => r.schema), refs.map((r) => r.name), SCANNED_RELKINDS]
    );
    return rows.map((r) => toRelation(r, []));
}

async function readColumns(db: Reader, schemas: string[]): Promise<Map<string, DbColumn[]>> {
    const rows = await db.query<{
        schema: string;
        table_name: string;
        name: string;
        type: string;
        not_null: boolean;
        is_pk: boolean | null;
    }>(
        "columns",
        `SELECT n.nspname AS schema, c.relname AS table_name, a.attname AS name,
                format_type(a.atttypid, a.atttypmod) AS type,
                a.attnotnull AS not_null,
                EXISTS (
                    SELECT 1 FROM pg_index i
                    WHERE i.indrelid = c.oid AND i.indisprimary AND a.attnum = ANY(i.indkey)
                ) AS is_pk
         FROM pg_attribute a
         JOIN pg_class c ON c.oid = a.attrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE a.attnum > 0 AND NOT a.attisdropped
           AND c.relkind::text = ANY($2) AND n.nspname = ANY($1)
         ORDER BY n.nspname, c.relname, a.attnum`,
        [schemas, SCANNED_RELKINDS]
    );

    const map = new Map<string, DbColumn[]>();
    for (const row of rows) {
        const key = `${row.schema}.${row.table_name}`;
        if (!map.has(key)) map.set(key, []);
        map.get(key)!.push({
            name: row.name,
            type: row.type,
            notNull: Boolean(row.not_null),
            isPrimaryKey: Boolean(row.is_pk)
        });
    }
    return map;
}

/**
 * A Postgres array literal of text, `{a,"b c","d, e"}`, as its elements.
 *
 * Splitting on commas read a role named `web readers, all` as two roles that
 * do not exist: a false `policy-role-unreachable` and a missed
 * `policy-always-true` on the role the policy actually names.
 */
export function parsePgTextArray(literal: string): string[] {
    const body = literal.trim().replace(/^\{/, "").replace(/\}$/, "");
    const out: string[] = [];
    let i = 0;
    while (i < body.length) {
        let value = "";
        if (body[i] === "\"") {
            i++;
            while (i < body.length && body[i] !== "\"") {
                if (body[i] === "\\") i++;
                value += body[i] ?? "";
                i++;
            }
            i++; // closing quote
            out.push(value);
        } else {
            while (i < body.length && body[i] !== ",") value += body[i++];
            value = value.trim();
            if (value && value.toUpperCase() !== "NULL") out.push(value);
        }
        while (i < body.length && body[i] !== ",") i++;
        i++; // the comma
    }
    return out;
}

export async function readPolicies(db: Reader, schemas: string[]): Promise<DbPolicy[]> {
    const rows = await db.query<{
        schemaname: string;
        tablename: string;
        policyname: string;
        permissive: string;
        roles: string[] | string;
        cmd: string;
        qual: string | null;
        with_check: string | null;
    }>(
        "policies",
        // `roles` is `name[]`, which node-postgres does not parse; as `text[]`
        // it arrives as an array.
        `SELECT schemaname, tablename, policyname, permissive, roles::text[] AS roles, cmd, qual, with_check
         FROM pg_policies
         WHERE schemaname = ANY($1)
         ORDER BY schemaname, tablename, policyname`,
        [schemas]
    );

    return rows.map((r) => ({
        schema: r.schemaname,
        table: r.tablename,
        name: r.policyname,
        permissive: String(r.permissive ?? "PERMISSIVE").toUpperCase() !== "RESTRICTIVE",
        // node-postgres yields text[] as an array; some drivers hand back "{a,b}".
        roles: Array.isArray(r.roles) ? r.roles : parsePgTextArray(String(r.roles ?? "")),
        command: (String(r.cmd ?? "ALL").toUpperCase() as PolicyCommand) ?? "ALL",
        using: r.qual,
        withCheck: r.with_check
    }));
}

/**
 * Privileges on each scanned relation, from the relation's ACL and from its
 * columns' ACLs.
 *
 * A column privilege is a privilege on the relation for what these checks ask:
 * `GRANT SELECT (id, email) ON users TO anon` on a table with RLS off hands
 * anon those columns of every row, and a column-level UPDATE grant next to a
 * `USING (true)` policy lets anon rewrite them. Reading `relacl` alone missed
 * both, so `rls-disabled` and `anonymous-write-allowed` said nothing.
 */
export async function readGrants(db: Reader, schemas: string[]): Promise<DbGrant[]> {
    const tableRows = await db.query<GrantRow>(
        "table privileges",
        `SELECT n.nspname AS schema, c.relname AS table_name,
                CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END AS grantee,
                a.privilege_type
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl, acldefault('r'::"char", c.relowner))) a
         WHERE c.relkind::text = ANY($2) AND n.nspname = ANY($1)`,
        [schemas, SCANNED_RELKINDS]
    );
    // A column with no privileges of its own has a NULL attacl, and a column
    // has no default ACL to fall back to: the relation's covers it.
    const columnRows = await db.query<GrantRow>(
        "column privileges",
        `SELECT DISTINCT n.nspname AS schema, c.relname AS table_name,
                CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END AS grantee,
                a.privilege_type
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_attribute att ON att.attrelid = c.oid
         CROSS JOIN LATERAL aclexplode(att.attacl) a
         WHERE att.attnum > 0 AND NOT att.attisdropped AND att.attacl IS NOT NULL
           AND c.relkind::text = ANY($2) AND n.nspname = ANY($1)`,
        [schemas, SCANNED_RELKINDS]
    );

    const known = new Set(["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"]);
    const map = new Map<string, DbGrant>();
    for (const row of [...tableRows, ...columnRows]) {
        // PG17 added MAINTAIN; anything unknown is not exposure and is dropped.
        if (!known.has(row.privilege_type)) continue;
        const key = JSON.stringify([row.schema, row.table_name, row.grantee]);
        if (!map.has(key)) {
            map.set(key, {
                schema: row.schema,
                table: row.table_name,
                grantee: row.grantee,
                privileges: []
            });
        }
        const privileges = map.get(key)!.privileges;
        const privilege = row.privilege_type as DbGrant["privileges"][number];
        if (!privileges.includes(privilege)) privileges.push(privilege);
    }
    return [...map.values()];
}

/**
 * Who holds USAGE on each schema. Every schema, not only the scanned ones: a
 * view or a foreign key can point outside the scan.
 *
 * `undefined`, not `[]`, when the read failed — an empty list would say no role
 * can use any schema and silence every check that gates on a grant, which is
 * the wrong direction for a scanner to fail in.
 */
export async function readSchemaUsage(
    db: Reader,
    diagnostics: IntrospectDiagnostics
): Promise<{ schema: string; grantee: string }[] | undefined> {
    const what = "schema privileges";
    const rows = await db.query<{ schema: string; grantee: string }>(
        what,
        `SELECT n.nspname AS schema,
                CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END AS grantee
         FROM pg_namespace n
         CROSS JOIN LATERAL aclexplode(COALESCE(n.nspacl, acldefault('n'::"char", n.nspowner))) a
         WHERE a.privilege_type = 'USAGE'`
    );
    if (diagnostics.degraded.some((entry) => entry.what === what)) return undefined;
    return rows.map((r) => ({ schema: r.schema, grantee: r.grantee }));
}

interface GrantRow extends Record<string, unknown> {
    schema: string;
    table_name: string;
    grantee: string;
    privilege_type: string;
}

export async function readViews(
    db: Reader,
    schemas: string[],
    serverVersionNum: number
): Promise<DbView[]> {
    const rows = await db.query<{
        schema: string;
        name: string;
        owner: string;
        kind: string;
        reloptions: string[] | null;
    }>(
        "views",
        `SELECT n.nspname AS schema, c.relname AS name, pg_get_userbyid(c.relowner) AS owner,
                c.relkind::text AS kind, c.reloptions
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE c.relkind = ANY(ARRAY['v','m']) AND n.nspname = ANY($1)
         ORDER BY n.nspname, c.relname`,
        [schemas]
    );

    const dependencies = await readViewDependencies(db);

    return rows.map((r) => ({
        schema: r.schema,
        name: r.name,
        owner: r.owner,
        // The option does not exist before PG 15, and never applies to a
        // materialized view. `null` means "the question does not apply here",
        // which is what the dependent check keys its wording off.
        securityInvoker:
            serverVersionNum < 150000 || r.kind === "m"
                ? null
                : reloptionIsOn(r.reloptions, "security_invoker"),
        dependsOn: dependencies.get(JSON.stringify([r.schema, r.name])) ?? []
    }));
}

/**
 * Whether a boolean reloption is set on, read the way Postgres reads it.
 *
 * Postgres stores a reloption as the text it was given, after checking it with
 * `parse_bool`, so `WITH (security_invoker = 1)` is stored as
 * `security_invoker=1` and means on. Matching only `true` and `on` reported such
 * a view as a critical bypass. A value `parse_bool` would refuse cannot be
 * stored, so anything unrecognised here is read as off — the direction that
 * reports rather than hides.
 */
function reloptionIsOn(reloptions: string[] | null, name: string): boolean {
    for (const option of reloptions ?? []) {
        const eq = option.indexOf("=");
        if (eq === -1 || option.slice(0, eq).toLowerCase() !== name) continue;
        return parsePgBool(option.slice(eq + 1)) === true;
    }
    return false;
}

/**
 * Postgres's `parse_bool`: `true`/`false`, `yes`/`no`, `on`/`off`, `1`/`0`,
 * case-insensitively, and any unambiguous prefix of the words — `t`, `ye`,
 * `of` — but not `o`, which could be either. `null` for anything else.
 */
export function parsePgBool(raw: string): boolean | null {
    const value = raw.trim().toLowerCase();
    if (value.length === 0) return null;
    const prefixOf = (word: string) => word.startsWith(value);
    switch (value[0]) {
        case "t":
            return prefixOf("true") ? true : null;
        case "f":
            return prefixOf("false") ? false : null;
        case "y":
            return prefixOf("yes") ? true : null;
        case "n":
            return prefixOf("no") ? false : null;
        case "o":
            if (value.length < 2) return null;
            if (prefixOf("on")) return true;
            return prefixOf("off") ? false : null;
        case "1":
            return value.length === 1 ? true : null;
        case "0":
            return value.length === 1 ? false : null;
        default:
            return null;
    }
}

/**
 * Base relations of each view, resolved through `pg_depend` → `pg_rewrite`.
 *
 * Deliberately transitive: a view over a view over a protected table is still a
 * path to that table, and the intermediate view's own options do not save it
 * (the outer view still executes as its own owner). Neither side is filtered to
 * the scanned schemas — a view in `public` reading a hidden schema is exactly
 * the case worth catching, and so is one reading it through a view that lives
 * there. Only the system catalogs' own views are left out.
 */
async function readViewDependencies(db: Reader): Promise<Map<string, { schema: string; table: string }[]>> {
    const rows = await db.query<ViewDependencyRow>(
        "view dependencies",
        `SELECT DISTINCT dn.nspname AS view_schema, dc.relname AS view_name,
                rn.nspname AS ref_schema, rc.relname AS ref_name
         FROM pg_depend d
         JOIN pg_rewrite rw ON rw.oid = d.objid
         JOIN pg_class dc ON dc.oid = rw.ev_class
         JOIN pg_namespace dn ON dn.oid = dc.relnamespace
         JOIN pg_class rc ON rc.oid = d.refobjid
         JOIN pg_namespace rn ON rn.oid = rc.relnamespace
         WHERE d.classid = 'pg_rewrite'::regclass
           AND d.refclassid = 'pg_class'::regclass
           AND dc.oid <> rc.oid
           AND dc.relkind = ANY(ARRAY['v','m'])
           AND rc.relkind::text = ANY($1)
           AND dn.nspname <> ALL(ARRAY['pg_catalog', 'information_schema'])`,
        [SCANNED_RELKINDS]
    );

    return resolveViewDependencies(rows);
}

export interface ViewDependencyRow extends Record<string, unknown> {
    view_schema: string;
    view_name: string;
    ref_schema: string;
    ref_name: string;
}

/**
 * The transitive closure of direct view dependencies, keyed by
 * `JSON.stringify([schema, name])`.
 *
 * Every view with a dependency of its own is expanded, wherever it lives, and
 * names are kept as pairs: `schema.name` split at the first dot is wrong for a
 * schema whose name has a dot in it.
 */
export function resolveViewDependencies(rows: ViewDependencyRow[]): Map<string, { schema: string; table: string }[]> {
    const key = (schema: string, name: string) => JSON.stringify([schema, name]);
    const direct = new Map<string, Map<string, { schema: string; table: string }>>();
    for (const row of rows) {
        const k = key(row.view_schema, row.view_name);
        if (!direct.has(k)) direct.set(k, new Map());
        direct.get(k)!.set(key(row.ref_schema, row.ref_name), { schema: row.ref_schema, table: row.ref_name });
    }

    const out = new Map<string, { schema: string; table: string }[]>();
    for (const [view, refs] of direct) {
        const seen = new Map<string, { schema: string; table: string }>();
        const queue = [...refs];
        while (queue.length > 0) {
            const [next, ref] = queue.shift()!;
            if (next === view || seen.has(next)) continue;
            seen.set(next, ref);
            queue.push(...(direct.get(next) ?? []));
        }
        out.set(view, [...seen.values()]);
    }
    return out;
}

async function readForeignKeys(db: Reader, schemas: string[]): Promise<DbForeignKey[]> {
    const rows = await db.query<{
        schema: string;
        table_name: string;
        ref_schema: string;
        ref_table: string;
        columns: string[] | null;
        ref_columns: string[] | null;
    }>(
        "foreign keys",
        `SELECT n.nspname AS schema, c.relname AS table_name,
                rn.nspname AS ref_schema, rc.relname AS ref_table,
                -- The ::text cast is load-bearing: attname is of type name, so
                -- array_agg yields name[] (OID 1003), which node-pg has no parser
                -- for and hands back as the raw literal "{post_id}". The declared
                -- string[] then lies, every column comparison silently fails to
                -- match, and junction-table-unprotected could never fire.
                (SELECT array_agg(att.attname::text ORDER BY k.ord)
                 FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
                 JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = k.attnum) AS columns,
                -- The ::text cast is load-bearing: attname is of type name, so
                -- array_agg yields name[] (OID 1003), which node-pg has no parser
                -- for and hands back as the raw literal "{post_id}". The declared
                -- string[] then lies, every column comparison silently fails to
                -- match, and junction-table-unprotected could never fire.
                (SELECT array_agg(att.attname::text ORDER BY k.ord)
                 FROM unnest(con.confkey) WITH ORDINALITY AS k(attnum, ord)
                 JOIN pg_attribute att ON att.attrelid = con.confrelid AND att.attnum = k.attnum) AS ref_columns
         FROM pg_constraint con
         JOIN pg_class c ON c.oid = con.conrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_class rc ON rc.oid = con.confrelid
         JOIN pg_namespace rn ON rn.oid = rc.relnamespace
         WHERE con.contype = 'f' AND n.nspname = ANY($1)
         ORDER BY n.nspname, c.relname, con.conname`,
        [schemas]
    );

    return rows.map((r) => ({
        schema: r.schema,
        table: r.table_name,
        columns: r.columns ?? [],
        refSchema: r.ref_schema,
        refTable: r.ref_table,
        refColumns: r.ref_columns ?? []
    }));
}

async function readRoutines(db: Reader, schemas: string[]): Promise<DbRoutine[]> {
    const rows = await db.query<{
        schema: string;
        name: string;
        owner: string;
        security_definer: boolean;
        proconfig: string[] | null;
    }>(
        "routines",
        `SELECT n.nspname AS schema, p.proname AS name, pg_get_userbyid(p.proowner) AS owner,
                p.prosecdef AS security_definer, p.proconfig
         FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = ANY($1) AND p.prokind = ANY(ARRAY['f','p'])
         ORDER BY n.nspname, p.proname`,
        [schemas]
    );

    return rows.map((r) => ({
        schema: r.schema,
        name: r.name,
        owner: r.owner,
        securityDefiner: Boolean(r.security_definer),
        mutableSearchPath: !(r.proconfig ?? []).some((c) => /^search_path=/i.test(c))
    }));
}

// ---------------------------------------------------------------------------
// Derived facts
// ---------------------------------------------------------------------------

/**
 * Can the scanning role see past RLS?
 *
 * Reported rather than corrected. A privileged scanner reads the true catalog,
 * which is what makes the findings accurate — but every finding then describes
 * what some *other* role gets, and the report has to say so or a reader will
 * assume the tool tested its own access.
 */
function isPrivileged(
    currentRole: string,
    server: { is_super?: boolean | null; bypass_rls?: boolean | null } | undefined,
    roles: DbRole[],
    relations: DbRelation[]
): boolean {
    if (server?.is_super || server?.bypass_rls) return true;

    const me = roles.find((r) => r.name === currentRole);
    if (me?.superuser || me?.bypassRls) return true;

    // Membership in a privileged role is the same power, one SET ROLE away.
    const inherited = new Set(me?.memberOf ?? []);
    if (roles.some((r) => inherited.has(r.name) && (r.superuser || r.bypassRls))) return true;

    // Ownership exempts from non-FORCE RLS on the owned tables.
    return relations.some((r) => r.owner === currentRole || inherited.has(r.owner));
}

/**
 * Which platform is in front of this database.
 *
 * Cheap and total: it reads the schema and role lists that were already
 * fetched, so a database missing any of these catalogs falls through to
 * `unknown` rather than erroring. The answer only ever changes the *wording* and
 * severity of `policy-anonymous-tautology`, so guessing wrong degrades a message
 * rather than inventing or hiding a finding.
 */
export function detectPlatform(allSchemas: string[], roles: DbRole[]): DbSnapshot["platform"] {
    const schema = new Set(allSchemas);
    const role = new Set(roles.map((r) => r.name));

    if (
        schema.has("auth") &&
        schema.has("storage") &&
        (role.has("anon") || role.has("authenticated") || role.has("service_role"))
    ) {
        return "supabase";
    }

    // The `cora` schema (`rebase` before 0.40), which every Corabase app
    // creates in its own database. Not the `cora_user` role: roles are
    // cluster-wide, so any database on a server that also hosts a Corabase app
    // was labelled Corabase — fixes printed `cora.uid()`, which does not exist
    // there, and uid tautologies were graded critical.
    if (schema.has("cora") || schema.has("rebase")) return "corabase";
    if (role.has("web_anon")) return "postgrest";
    if (role.has("neon_superuser") || schema.has("neon")) return "neon";

    return "unknown";
}

/**
 * Roles an untrusted caller plausibly arrives as.
 *
 * `service_role` is excluded on purpose. It exists, and it is in `roles`, but it
 * is the *trusted* bypass identity: treating it as exposed would flag every
 * table in every Supabase project as critical, which is both useless and wrong.
 *
 * `connecting` is the role the scan came in as, passed only when it is not
 * privileged — see the call site.
 */
export function exposedRolesFor(roles: DbRole[], requestRoles: string[], explicit?: string[], connecting?: string): string[] {
    const present = new Set(roles.map((r) => r.name));
    const named = [...CANDIDATE_EXPOSED_ROLES, ...requestRoles, ...(explicit ?? []), ...(connecting ? [connecting] : [])];
    // A role named with `--role` that does not exist never reaches here:
    // `assertRolesExist` refuses the scan, because dropping it would narrow the
    // run without saying so. The filter still stands for the built-in
    // candidates, most of which are absent on any given database.
    return ["PUBLIC", ...new Set(named.filter((r) => present.has(r)))];
}

/**
 * Refuse a `--role` that is not in `pg_roles`.
 *
 * Not a warning, for the reason spelled out on {@link UnknownRoleError}. The
 * one exception is a degraded `roles` read: with no catalogue to check against,
 * every name would look unknown, and turning a partial catalogue read into
 * "your flag is wrong" would send the reader after the wrong problem.
 */
function assertRolesExist(roles: DbRole[], requested: string[] | undefined, diagnostics: IntrospectDiagnostics): void {
    if (!requested || requested.length === 0) return;
    if (diagnostics.degraded.some((entry) => entry.what === "roles")) return;

    const present = new Set(roles.map((r) => r.name));
    const unknown = [...new Set(requested.filter((role) => !present.has(role)))];
    if (unknown.length > 0) throw new UnknownRoleError(unknown);
}

/**
 * Roles that can read or write a scanned table and are neither exposed nor
 * trusted.
 *
 * "Trusted" is deliberately generous — every role this can explain is one the
 * user does not have to think about. A grantee is explained when it is a
 * superuser, holds BYPASSRLS (RLS is a no-op for it, so no policy this tool
 * checks would constrain it anyway), owns the relation, is the role the scan
 * connected as, or is platform bookkeeping (`pg_*`, `cloudsql*`, Supabase's
 * `service_role`, which is the documented trusted bypass).
 *
 * SELECT alone counts. It used to be filtered out as "a normal, deliberate
 * grant on a reference table", which reads the risk backwards: the finding this
 * whole tool exists for is `rls-disabled`, and what an RLS-disabled table
 * hands a role holding nothing but SELECT is every row in it. A read-only
 * reporting role reachable from the internet is the textbook leak, and the
 * caveat that exists to stop a false negative was skipping exactly that shape.
 *
 * What is left is the interesting set: a named role with data access that this
 * tool has no opinion about. It may be a service account nothing can
 * authenticate as — `cora_user` is NOLOGIN by design — or it may be exactly
 * the role the API connects as. The scan cannot tell from the catalog, so it
 * names them and lets the reader decide.
 */
function unrecognizedGranteesFor(
    grants: DbGrant[],
    roles: DbRole[],
    relations: DbRelation[],
    exposed: string[],
    currentRole: string
): string[] {
    const exposedSet = new Set(exposed.map((r) => r.toLowerCase()));
    const byName = new Map(roles.map((r) => [r.name.toLowerCase(), r]));
    const owners = new Set(relations.map((r) => r.owner.toLowerCase()));
    // TRUNCATE, REFERENCES and TRIGGER are not data access, so a grant of only
    // those does not make a role worth a sentence here.
    const dataAccess = new Set(["SELECT", "INSERT", "UPDATE", "DELETE"]);

    const out = new Set<string>();
    for (const grant of grants) {
        const name = grant.grantee;
        const key = name.toLowerCase();

        if (exposedSet.has(key) || isPublicName(name)) continue;
        if (key === currentRole.toLowerCase()) continue;
        if (owners.has(key)) continue;
        if (key.startsWith("pg_") || key.startsWith("cloudsql") || key === "service_role") continue;

        const role = byName.get(key);
        if (role?.superuser || role?.bypassRls) continue;

        if (!grant.privileges.some((p) => dataAccess.has(p))) continue;

        out.add(name);
    }
    return [...out].sort();
}

function isPublicName(name: string): boolean {
    return name.toUpperCase() === "PUBLIC";
}
