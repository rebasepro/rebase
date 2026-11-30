import chalk from "chalk";
import { outWarn, outError } from "./cli-output";
import { extractCauseMessage } from "./utils/error-cause";
import { redactConnectionPasswords } from "./utils/connection-string";
import { detectProjectPackageManager, withAppClient, type ProjectPackageManager } from "./cli-helpers";

/**
 * Detect whether an error (or AggregateError wrapping multiple attempts)
 * represents an ECONNREFUSED — i.e. the database is simply not running.
 *
 * Handles:
 * - Direct `{ code: "ECONNREFUSED" }` errors from Node `net`
 * - `AggregateError` from dual-stack IPv4+IPv6 connection attempts
 * - Drizzle's `cause`-wrapped pg errors
 */
export function isEconnrefused(err: unknown): boolean {
    if (!err || typeof err !== "object") return false;
    const e = err as { code?: string; cause?: unknown; errors?: unknown[] };
    if (e.code === "ECONNREFUSED") return true;
    // AggregateError from Node net (dual-stack IPv4 + IPv6)
    if (Array.isArray(e.errors)) {
        return e.errors.some(inner =>
            inner && typeof inner === "object" && (inner as { code?: string }).code === "ECONNREFUSED"
        );
    }
    // Drizzle wraps the pg error in `cause`
    if (e.cause && typeof e.cause === "object") {
        return isEconnrefused(e.cause);
    }
    return false;
}

/**
 * Detect PostgreSQL authentication failures.
 * PG error codes: 28P01 (invalid_password), 28000 (invalid_authorization_specification)
 */
export function isAuthFailure(err: unknown): boolean {
    if (!err || typeof err !== "object") return false;
    const e = err as { code?: string; cause?: unknown };
    if (e.code === "28P01" || e.code === "28000") return true;
    if (e.cause && typeof e.cause === "object") {
        return isAuthFailure(e.cause);
    }
    // Also check the message for common pg auth failure text
    if ("message" in e && typeof (e as { message?: string }).message === "string") {
        const msg = (e as { message: string }).message.toLowerCase();
        if (msg.includes("password authentication failed") || msg.includes("no pg_hba.conf entry")) {
            return true;
        }
    }
    return false;
}

/**
 * Detect the "SSL is not enabled on the server" failure — the client attempted
 * an SSL handshake against a Postgres server that doesn't support it (common
 * with a plain local dev database). The fix is `?sslmode=disable` on the URL.
 */
export function isSslNotEnabled(err: unknown): boolean {
    if (!err || typeof err !== "object") return false;
    const e = err as { message?: string; cause?: unknown };
    if (typeof e.message === "string" && e.message.toLowerCase().includes("ssl is not enabled on the server")) {
        return true;
    }
    if (e.cause && typeof e.cause === "object") {
        return isSslNotEnabled(e.cause);
    }
    return false;
}

/** Node's codes for a server certificate no trusted authority vouches for. */
const UNTRUSTED_CERTIFICATE_CODES = new Set([
    "DEPTH_ZERO_SELF_SIGNED_CERT",
    "SELF_SIGNED_CERT_IN_CHAIN",
    "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
    "UNABLE_TO_GET_ISSUER_CERT_LOCALLY"
]);

/**
 * Whether the connection failed because the server's certificate is not signed
 * by an authority Node trusts.
 *
 * Almost always a managed database whose URL says `sslmode=require`:
 * node-postgres reads `require` as `verify-full`, where libpq — `psql`, Atlas,
 * the provider's own docs — reads it as "encrypted, not verified". The same
 * URL that `psql` accepts then fails here with `self-signed certificate`.
 * Matched on the error code, through Drizzle's `cause` and a dual-stack
 * `AggregateError`.
 */
export function isUntrustedServerCertificate(err: unknown): boolean {
    if (!err || typeof err !== "object") return false;
    if ("code" in err && typeof err.code === "string" && UNTRUSTED_CERTIFICATE_CODES.has(err.code)) return true;
    if ("cause" in err && isUntrustedServerCertificate(err.cause)) return true;
    if (err instanceof AggregateError) return err.errors.some(isUntrustedServerCertificate);
    return false;
}

/**
 * The database a connection was refused by because it is closed to new
 * connections (`ALLOW_CONNECTIONS false`), or null.
 *
 * Postgres says it as `database "x" is not currently accepting connections`,
 * SQLSTATE 55000. That code also covers failures that have nothing to do with
 * connecting (`lastval is not yet defined in this session`), so the sentence is
 * what is matched, through Drizzle's `cause` and a dual-stack `AggregateError`.
 */
export function closedDatabaseName(err: unknown): string | null {
    if (!err || typeof err !== "object") return null;
    if ("message" in err && typeof err.message === "string") {
        const named = /database "(.+)" is not currently accepting connections/.exec(err.message);
        if (named) return named[1];
    }
    if (err instanceof AggregateError) {
        for (const inner of err.errors) {
            const named = closedDatabaseName(inner);
            if (named) return named;
        }
    }
    return "cause" in err ? closedDatabaseName(err.cause) : null;
}

/**
 * Detect PostgreSQL "cannot drop ... because other objects depend on it"
 * (error code 2BP01, dependent_objects_still_exist). This is the failure that
 * strands a declarative `db push` half-applied when a collection is removed but
 * an enum type it defined is still referenced by another object.
 */
export function isDependencyDropError(err: unknown): boolean {
    if (!err || typeof err !== "object") return false;
    const e = err as { code?: string; message?: string; cause?: unknown };
    if (e.code === "2BP01") return true;
    if (typeof e.message === "string") {
        const msg = e.message.toLowerCase();
        if (msg.includes("other objects depend on it") || msg.includes("cannot drop type")) {
            return true;
        }
    }
    if (e.cause && typeof e.cause === "object") {
        return isDependencyDropError(e.cause);
    }
    return false;
}

/**
 * Parse host:port from a DATABASE_URL for display purposes.
 *
 * Exported because every message about a connection has to name the thing it
 * could not reach, and the boot path needs the same rendering the CLI banners
 * use — including the same refusal to print the URL itself, which carries the
 * password.
 */
export function parseHostInfo(databaseUrl: string): string {
    try {
        const parsed = new URL(databaseUrl);
        return `${parsed.hostname}:${parsed.port || 5432}`;
    } catch {
        return "unknown";
    }
}

/**
 * The sentence the operating system actually produced, dug out of the wrappers.
 *
 * `connect ECONNREFUSED 127.0.0.1:5432` is written by `net`, then wrapped by
 * `pg`, then wrapped again by Drizzle as `Failed query: …` — and on a
 * dual-stack host it is not in `.cause` at all but inside the
 * `AggregateError.errors` array of one attempt per resolved address. Printing
 * the banner without it loses the one token every search engine, runbook and
 * colleague recognises.
 */
export function deepestErrorMessage(err: unknown): string | null {
    if (!err || typeof err !== "object") return null;
    const e = err as { message?: string; code?: string; cause?: unknown; errors?: unknown[] };

    if (Array.isArray(e.errors)) {
        for (const inner of e.errors) {
            const deeper = deepestErrorMessage(inner);
            if (deeper) return deeper;
        }
    }
    if (e.cause) {
        const deeper = deepestErrorMessage(e.cause);
        if (deeper) return deeper;
    }
    if (typeof e.message === "string" && e.message && !e.message.startsWith("Failed query:")) {
        return e.code ? `${e.message} (${e.code})` : e.message;
    }
    return null;
}

/** One indented line naming the driver's own reason, or nothing. */
function driverReasonLine(err: unknown): string {
    const reason = err === undefined ? null : deepestErrorMessage(err);
    return reason ? `  The driver said: ${reason}\n\n` : "";
}

/**
 * What named the database a db command connects to, as the CLI resolved it
 * and says in `CORABASE_DATABASE_SOURCE`: `flag` (`--database-url`),
 * `environment` (the shell's DATABASE_URL), `env-file` (`.env`), `branch` (a
 * `db branch switch`), `docker` / `last-dev` (the compose `db` service) or
 * `managed` (the managed development database). `undefined` when nothing
 * says — a boot, or the driver run by hand.
 */
function databaseSource(): string | undefined {
    const source = process.env.CORABASE_DATABASE_SOURCE?.trim();
    return source ? source : undefined;
}

/** Where the connection string is, in the words a reader looks for it by. */
function connectionStringPlace(source: string | undefined): string {
    switch (source) {
        case "flag": return "the URL passed with --database-url";
        case "environment": return "DATABASE_URL in this shell's environment";
        default: return "DATABASE_URL";
    }
}

/** The fixes for a database that does not answer, for what named it. */
function connectionRefusedFixes(source: string | undefined): string[] {
    switch (source) {
        case "flag": return ["Check the URL passed with --database-url, and that its server is running"];
        case "environment": return ["Check DATABASE_URL in this shell's environment, and that its server is running"];
        case "env-file": return ["Verify DATABASE_URL in your .env file, and that its server is running"];
        case "branch": return [
            "The branch's database is on the server DATABASE_URL in .env names: start that server",
            "Or leave the branch: corabase db branch switch --off"
        ];
        case "docker":
        case "last-dev": return ["docker compose up -d db          (the project's Postgres in Docker)"];
        case "managed": return ["Restart the managed development database: corabase db stop, then run the command again"];
        default: return [
            "docker compose up -d db          (the service a Corabase scaffold ships)",
            "brew services start postgresql@18",
            "Verify DATABASE_URL in your .env file"
        ];
    }
}

/**
 * Format a diagnostic banner for ECONNREFUSED errors.
 */
function formatConnectionRefusedBanner(databaseUrl: string, err?: unknown): string {
    const hostInfo = parseHostInfo(databaseUrl);
    return (
        `\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
        `  ❌  Cannot connect to PostgreSQL at ${hostInfo}\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
        `\n` +
        driverReasonLine(err) +
        `  The database server is not running or is not accepting\n` +
        `  connections. Common fixes:\n` +
        `\n` +
        connectionRefusedFixes(databaseSource()).map((fix) => `    • ${fix}\n`).join("") +
        `\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n`
    );
}

/**
 * Format a diagnostic banner for authentication failures.
 */
function formatAuthFailureBanner(databaseUrl: string, err?: unknown): string {
    const hostInfo = parseHostInfo(databaseUrl);
    let username = "unknown";
    try {
        username = new URL(databaseUrl).username || "unknown";
    } catch { /* ignore */ }

    return (
        `\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
        `  ❌  Authentication failed for user "${username}" at ${hostInfo}\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
        `\n` +
        driverReasonLine(err) +
        `  PostgreSQL rejected the credentials. Common fixes:\n` +
        `\n` +
        `    • Check the username and password in ${connectionStringPlace(databaseSource())}\n` +
        `    • Verify the user exists:  psql -c "\\du"\n` +
        `    • Reset the password:  ALTER USER ${username} PASSWORD 'new_password';\n` +
        `\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n`
    );
}

/**
 * Format a diagnostic banner for "SSL is not enabled on the server".
 */
function formatSslNotEnabledBanner(databaseUrl: string): string {
    const hostInfo = parseHostInfo(databaseUrl);
    const suggestion = databaseUrl.includes("?") ? "&sslmode=disable" : "?sslmode=disable";
    return (
        `\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
        `  ❌  SSL is not enabled on the PostgreSQL server at ${hostInfo}\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
        `\n` +
        `  The client tried to connect over SSL, but the server does not\n` +
        `  support it. This is normal for a plain local dev database.\n` +
        `\n` +
        `  Fix: append ${chalk.bold("sslmode=disable")} to DATABASE_URL, e.g.\n` +
        `\n` +
        `    DATABASE_URL=...${suggestion}\n` +
        `\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n`
    );
}

/**
 * `databaseUrl` with `sslmode=no-verify` in place of its own `sslmode`, the
 * password masked, for a banner to print. Null when it is not a postgres URL.
 */
function withNoVerify(databaseUrl: string): string | null {
    let url: URL;
    try {
        url = new URL(databaseUrl);
    } catch {
        return null;
    }
    if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") return null;
    if (url.password) url.password = "***";
    url.searchParams.delete("uselibpqcompat");
    url.searchParams.set("sslmode", "no-verify");
    url.search = Array.from(url.searchParams.entries())
        .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
        .join("&");
    return url.toString();
}

/**
 * The banner for a server certificate Node does not trust. See
 * {@link isUntrustedServerCertificate}. Both ways out are named: verify it
 * against the provider's CA, or encrypt without verifying, which is what
 * `sslmode=require` already means to every libpq tool.
 */
function formatUntrustedCertificateBanner(databaseUrl: string): string {
    const hostInfo = parseHostInfo(databaseUrl);
    const suggestion = withNoVerify(databaseUrl);
    return (
        `\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
        `  ❌  The certificate of the PostgreSQL server at ${hostInfo} is not trusted\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
        `\n` +
        `  The server's certificate is not signed by an authority Node trusts.\n` +
        `  Corabase's Postgres driver reads ${chalk.bold("sslmode=require")} as "encrypt and verify\n` +
        `  the certificate", which is stricter than what ${chalk.bold("require")} means to psql.\n` +
        `\n` +
        `  To encrypt without verifying, as psql does, use ${chalk.bold("sslmode=no-verify")}:\n` +
        `\n` +
        `    DATABASE_URL=${suggestion ?? "postgresql://…?sslmode=no-verify"}\n` +
        `\n` +
        `  Corabase's CLI passes it to Atlas, pg_dump and psql as sslmode=require.\n` +
        `  To verify instead, download the provider's CA certificate and use\n` +
        `  ${chalk.bold("sslmode=verify-full&sslrootcert=/path/to/ca.pem")}.\n` +
        `\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n`
    );
}

/**
 * Format a diagnostic banner for a database closed to new connections.
 *
 * Nothing in a development database closes one but `corabase db branch create
 * --force`, which does it for the length of the copy; one killed before it
 * opened it again leaves the project's database refusing everything. Every
 * `corabase db branch` command opens it again before it does anything else, so
 * that is the command named — with the statement itself, for a server the CLI
 * cannot reach that way.
 */
function formatClosedDatabaseBanner(databaseUrl: string, database: string, err?: unknown): string {
    const hostInfo = parseHostInfo(databaseUrl);
    const reopen = databaseSource() === "flag"
        ? "corabase db branch list --database-url <the same URL>"
        : "corabase db branch list";
    return (
        `\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
        `  ❌  Database "${database}" at ${hostInfo} is closed to new connections\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
        `\n` +
        driverReasonLine(err) +
        `  It is set to refuse every new connection (ALLOW_CONNECTIONS false).\n` +
        `  \`corabase db branch create --force\` closes its source for the copy, and\n` +
        `  one stopped before it finished (a closed terminal, a kill) leaves it\n` +
        `  closed. Nothing in it is lost. Open it again with:\n` +
        `\n` +
        `    ${chalk.bold.green(reopen)}\n` +
        `      (every corabase db branch command opens it before anything else)\n` +
        `\n` +
        `  or run this, connected to the server's postgres database:\n` +
        `\n` +
        `    ALTER DATABASE "${database.replace(/"/g, '""')}" ALLOW_CONNECTIONS true;\n` +
        `\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n`
    );
}

/**
 * Format a diagnostic banner for a dependency-drop failure during `db push`.
 * Explains that the database may be left partially migrated and how to recover.
 *
 * The DROP reads the connection string from `corabase db url`, as the NOT NULL
 * box's backfill does: on the managed development database `.env` leaves
 * `DATABASE_URL` unset, and the shell has none.
 */
function formatDependencyDropBanner(manager: ProjectPackageManager = detectProjectPackageManager()): string {
    return (
        `\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
        `  ❌  Schema push failed: a type/table could not be dropped\n` +
        `      because other objects still depend on it.\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
        `\n` +
        `  ${chalk.yellow("The database may now be partially migrated.")} Atlas applies\n` +
        `  statements individually, so earlier changes in this push may\n` +
        `  already be committed while later ones failed.\n` +
        `\n` +
        `  This commonly happens when a table is removed but an enum\n` +
        `  type it defined is still referenced. To recover:\n` +
        `\n` +
        `    1. Inspect the leftover object named in the error above.\n` +
        `    2. Drop it with CASCADE, e.g.:\n` +
        `         psql "$(${projectRebaseCommand(manager)} db url)" -c 'DROP TYPE "<name>" CASCADE;'\n` +
        `    3. Re-run:  ${chalk.bold.green("corabase db push")}\n` +
        `\n` +
        `  Prefer a safe, versioned workflow? Use ${chalk.bold("corabase db generate")}\n` +
        `  + ${chalk.bold("corabase db migrate")} instead of push for destructive changes.\n` +
        `\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n`
    );
}

/**
 * Pre-flight check: verify that the database is reachable before running
 * a heavy subprocess (Atlas, migrations, etc.).
 *
 * Exits with code 1 and a friendly banner on known failure modes.
 * On unknown errors, logs a warning and allows the caller to proceed.
 */
export async function checkDatabaseConnectivity(databaseUrl: string): Promise<void> {
    try {
        // On the command's own connection, which every step after this uses
        // too — so a probe that passes leaves it open rather than closing a
        // connection the next step would reopen. See `withAppClient`.
        await withAppClient(databaseUrl, client => client.query("SELECT 1"), { connectionTimeoutMillis: 5000 });
    } catch (err: unknown) {
        if (isEconnrefused(err)) {
            outError(formatConnectionRefusedBanner(databaseUrl, err));
            process.exit(1);
        }
        if (isAuthFailure(err)) {
            outError(formatAuthFailureBanner(databaseUrl, err));
            process.exit(1);
        }
        if (isSslNotEnabled(err)) {
            outError(formatSslNotEnabledBanner(databaseUrl));
            process.exit(1);
        }
        const closed = closedDatabaseName(err);
        if (closed) {
            outError(formatClosedDatabaseBanner(databaseUrl, closed, err));
            process.exit(1);
        }
        // Unknown error — warn but don't block; let the downstream tool surface details
        outWarn(chalk.yellow(`  ⚠  Could not verify database connectivity: ${err instanceof Error ? err.message : String(err)}`));
        outWarn(chalk.gray("    Proceeding anyway — the command may fail if the database is unreachable."));
    }
}

/**
 * Post-hoc error diagnosis for direct database operations (e.g. applyPolicies).
 * Returns a formatted diagnostic string if the error matches a known pattern,
 * or null if unrecognized.
 */
export function diagnoseDbError(err: unknown, databaseUrl?: string): string | null {
    if (isEconnrefused(err)) {
        return formatConnectionRefusedBanner(databaseUrl || "", err);
    }
    if (isAuthFailure(err)) {
        return formatAuthFailureBanner(databaseUrl || "", err);
    }
    if (isSslNotEnabled(err)) {
        return formatSslNotEnabledBanner(databaseUrl || "");
    }
    if (isUntrustedServerCertificate(err)) {
        return formatUntrustedCertificateBanner(databaseUrl || "");
    }
    const closed = closedDatabaseName(err);
    if (closed) {
        return formatClosedDatabaseBanner(databaseUrl || "", closed, err);
    }
    if (isDependencyDropError(err)) {
        return formatDependencyDropBanner();
    }
    return null;
}

/**
 * Say why the command failed, on the way out.
 *
 * The entry point below used to be `.catch(() => process.exit(1))`, which threw
 * the error away. Every message this file and its services raise — "Branch
 * \"x\" already exists.", "the source database has active connections", "Branch
 * name is too long" — was written, wrapped in the right PG error code, and then
 * discarded one frame before it reached a terminal. What a developer saw was a
 * header line, no error, and exit 1.
 *
 * Two shapes are deliberately kept quiet:
 *
 * - **A child process that already spoke.** Atlas, `pg_dump` and `psql` run
 *   with inherited stdio, so their diagnosis is on the terminal already and
 *   execa's wrapper adds only `Command failed with exit code 1: atlas …`.
 *   `packages/cli` filters exactly these two phrasings one level up
 *   (`runDbCommand`), and this is that filter, for the process that is actually
 *   throwing.
 *
 * - **A message that is only a query.** Drizzle reports failures as
 *   `Failed query: <sql> params:` and hides the real PostgreSQL error in
 *   `cause`, so the wrapper alone tells a reader nothing they can act on. The
 *   cause is appended when it says something the message does not.
 *
 * - **An error that has already printed its own diagnosis**, marked
 *   `alreadyReported`. `CollectionsPathMissing` is one: it prints the path, what
 *   it resolved to and the cwd it resolved against, and then throws so the entry
 *   point owns the exit code. Repeating its one-line summary underneath would
 *   undo the "printed once" this whole path exists for.
 *
 * Whatever is printed has its connection-string passwords replaced (see
 * `redactConnectionPasswords`): a driver or tool error can quote the URL it was
 * given, and this line lands in terminals and CI logs.
 */
export function reportCommandFailure(error: unknown): void {
    const message = redactConnectionPasswords(error instanceof Error ? error.message : String(error ?? ""));

    if ((error as { alreadyReported?: boolean } | null)?.alreadyReported) return;
    if (!message || /Command failed|exited with code/i.test(message)) return;

    outError("");
    outError(chalk.red(`  ✗ ${message}`));

    const rawCause = extractCauseMessage(error);
    const cause = rawCause ? redactConnectionPasswords(rawCause) : rawCause;
    if (cause && !message.includes(cause)) {
        outError(chalk.gray(`    ${cause}`));
    }
    outError("");
}

/* ------------------------------------------------------------------------- *
 * Atlas failures that have a remedy
 *
 * Atlas runs with a teed stderr, so what reaches these is its output as text,
 * not a `pg` error object carrying a `code`. They are deliberately NOT part of
 * `diagnoseDbError`: that one is shared with the boot path, and "record a
 * baseline with `corabase db migrate`" is advice for somebody standing at a
 * terminal, not for a container that has just failed to start.
 * ------------------------------------------------------------------------- */

/** The table Atlas keeps its migration history in, in the `rebase` schema. */
const ATLAS_REVISIONS_TABLE = "atlas_schema_revisions";

/**
 * `migrate apply` refusing because the database already has the schema.
 *
 * `42710` (duplicate_object), `42P07` (duplicate_table), `42701`
 * (duplicate_column) and `42P06` (duplicate_schema) are what a migration hits
 * when boot-ensure — or a `db push` — has already provisioned the objects it
 * was going to create. Since boot-ensure provisions *every* production
 * database, this is the normal case rather than the exotic one, and the raw
 * failure (`pq: type "posts_status" already exists (42710)`, then `sql/migrate:
 * write revision: … current transaction is aborted`) names no way forward.
 *
 * `42701` is the everyday one in development: `corabase dev` adds a new
 * column at boot, `db generate` writes the migration that adds it, and
 * `db migrate` then finds it there. A column is named `table.column`.
 */
export function parseAlreadyProvisioned(text: string): { object: string; code: string } | null {
    const column = /column "([^"]+)" of relation "([^"]+)" already exists/.exec(text);
    if (column && /42701/.test(text)) return { object: `${column[2]}.${column[1]}`, code: "42701" };

    const withCode = /(?:type|relation|constraint|schema) "([^"]+)" already exists \((42710|42P07|42P06)\)/.exec(text);
    const bare = /(?:type|relation|constraint|schema) "([^"]+)" already exists/.exec(text);
    // Atlas's own revisions table is not schema a migration creates: Atlas
    // failed to set up the history `--baseline` writes into, so a baseline
    // fails the same way.
    if ((withCode ?? bare)?.[1] === ATLAS_REVISIONS_TABLE) return null;
    if (withCode) return { object: withCode[1], code: withCode[2] };
    // Some Atlas builds keep the SQLSTATE on a following line instead.
    const code = /42P07|42P06|42710/.exec(text)?.[0];
    if (bare && code) return { object: bare[1], code };
    return null;
}

/**
 * The migration Atlas was running when it failed: `from version "<v>"` in
 * `sql/migrate: executing statement "…" from version "20261013201353": …`.
 */
export function parseFailedMigrationVersion(text: string): string | null {
    return /from version "([^"]+)"/.exec(text)?.[1] ?? null;
}

/**
 * What to do about it: tell Atlas the database is already at a version.
 *
 * Atlas's own mechanism (`migrate apply --baseline <version>`), not a ledger of
 * ours — it writes the revision row Atlas reads, so every later `corabase db
 * migrate` is an ordinary one.
 */
export function formatBaselineRemedy(version: string | null, object?: string, failedVersion?: string | null): string {
    const versionToken = version ?? "<version>";
    // Named too when it is not the newest: marking the newest also skips the
    // migrations after the one that failed, which boot may not have covered
    // (a data migration, an index written by hand).
    const onlyTheFailedOne = failedVersion && failedVersion !== version
        ? `  To mark only the migration that failed, and run the ones after it:\n` +
          `\n` +
          `    ${chalk.bold.green(`corabase db migrate --baseline ${failedVersion}`)}\n` +
          `\n`
        : "";
    return (
        `\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
        `  ❌  This database already has the schema this migration creates\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
        `\n` +
        (object ? `  ${chalk.gray(`"${object}" is already there, so the migration cannot create it.`)}\n\n` : "") +
        `  Nothing is wrong with the migration — the database was provisioned\n` +
        `  another way. Every Corabase boot ensures the schema, and ${chalk.bold("corabase db push")}\n` +
        `  applies it directly, so a database that has ever run either one is\n` +
        `  ahead of the migrations recorded on it.\n` +
        `\n` +
        `  Record where it already is, once; the same command then runs the\n` +
        `  migrations after it, and every later ${chalk.bold("corabase db migrate")} is an ordinary one:\n` +
        `\n` +
        `    ${chalk.bold.green(`corabase db migrate --baseline ${versionToken}`)}\n` +
        `\n` +
        `  The baseline is the version already applied — the numeric prefix of\n` +
        `  the migration file describing what is in the database now. It and\n` +
        `  everything before it are marked done.\n` +
        `\n` +
        onlyTheFailedOne +
        `  On a database nothing has ever booted against, none of this is needed.\n` +
        `\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n`
    );
}

/**
 * Atlas's whole report when a connection was closed before it answered:
 * `Error: EOF`, sometimes with the step in front (`Error: postgres: querying
 * system variables: EOF`). The line names neither the database nor the
 * connection, so on its own it reads like a crash.
 */
export function parseConnectionEof(text: string): boolean {
    return /^Error: (?:.*: )?EOF\s*$/m.test(text);
}

/**
 * What a closed connection means, and that running the command again is safe.
 *
 * On the managed development database it is almost always the connection
 * limit. PGlite is one session behind a socket server that accepts only a few
 * connections; a running `corabase dev` holds some, `atlas schema apply` opens
 * two, and the one over the limit is closed unanswered. Measured: with the
 * daemon's limit of four and three held, `db push --dry-run` failed with a
 * bare `Error: EOF`; with two held it passed. The dev server's pool lets an
 * idle connection go after 30 seconds (`idleTimeoutMillis` in connection.ts),
 * which is why a later attempt usually works.
 */
export function formatConnectionEofBanner(managed: boolean): string {
    const why = managed
        ? `  The managed development database accepts only a few connections at a\n` +
          `  time, and a running ${chalk.bold("corabase dev")} holds some of them. Atlas opened one more,\n` +
          `  and it was closed before the database answered.\n`
        : `  The server, or a proxy or pooler in front of it, closed the connection:\n` +
          `  a restart, a connection limit, or a reaper for idle connections.\n`;
    const next = managed
        ? `  Run the command again in a moment: it is safe to repeat, and the dev\n` +
          `  server lets an idle connection go after 30 seconds. If it keeps failing,\n` +
          `  stop ${chalk.bold("corabase dev")} while you run it.\n`
        : `  Run the command again: it is safe to repeat. If it keeps failing, check\n` +
          `  the server's connection limit and that it is up: ${chalk.bold("corabase doctor")}.\n`;
    return (
        `\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
        `  ❌  Atlas lost its connection to the database (EOF)\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
        `\n` +
        why +
        `\n` +
        next +
        `\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n`
    );
}

/** `ALTER TABLE … SET NOT NULL` on a table that already holds rows (23502). */
export function parseNotNullViolation(text: string): { table: string; column: string } | null {
    const match = /column "([^"]+)" of relation "([^"]+)" contains null values/.exec(text);
    return match ? { table: match[2], column: match[1] } : null;
}

/**
 * Whether the column that refused NOT NULL was being added by this push, read
 * from the statement Atlas was running: `true` for `ADD COLUMN "<column>"`,
 * `false` for any other statement that names it (`ALTER COLUMN … SET NOT
 * NULL`), `null` when the error carried no statement.
 */
export function notNullColumnIsNew(stderr: string, column: string): boolean | null {
    const statement = parseFailedStatement(stderr);
    if (!statement) return null;
    const quoted = column.replace(/"/g, "\"\"").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`ADD\\s+COLUMN\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?"${quoted}"`, "i").test(statement);
}

/**
 * `rebase`, spelled the way a project runs it from its own shell: a scaffold
 * keeps the CLI in `node_modules/.bin`, not on PATH, so it is `pnpm exec
 * rebase`, as `corabase start`'s hint and `corabase init`'s next steps spell it.
 */
function projectRebaseCommand(manager: ProjectPackageManager): string {
    switch (manager) {
        case "pnpm": return "pnpm exec corabase";
        case "npm": return "npx corabase";
        case "yarn": return "yarn corabase";
        case "bun": return "bunx corabase";
        default: return "corabase";
    }
}

/** A PostgreSQL identifier, double-quoted, with any `"` in it doubled. */
function sqlIdentifier(name: string): string {
    return `"${name.replace(/"/g, "\"\"")}"`;
}

/**
 * `text` as one double-quoted `sh` word: `\`, `"`, `$` and a backtick are the
 * characters a double-quoted string does not take literally.
 */
function shDoubleQuoted(text: string): string {
    return `"${text.replace(/[\\"$`]/g, "\\$&")}"`;
}

/**
 * The backfill for a column that refused NOT NULL, as one line a POSIX shell
 * runs once the value is typed between its single quotes.
 *
 * The SQL is the shell's double-quoted word, so the value's own quotes are
 * SQL's: `'tbd'`, or `'O''Brien'` for a value with a quote in it, as SQL
 * writes one. It was the SQL in shell single quotes, and the first quote a
 * value was typed with ended the shell's: `= 'tbd'` reached psql as `= tbd`,
 * `column "tbd" does not exist`.
 *
 * `corabase db url`, not `$DATABASE_URL`: on the managed development database
 * `.env` leaves DATABASE_URL unset, and the shell has none.
 */
export function backfillCommand(table: string, column: string, manager: ProjectPackageManager): string {
    const sql = `UPDATE ${sqlIdentifier(table)} SET ${sqlIdentifier(column)} = '…' WHERE ${sqlIdentifier(column)} IS NULL;`;
    return `psql "$(${projectRebaseCommand(manager)} db url)" -c ${shDoubleQuoted(sql)}`;
}

/**
 * The ways out, and only the ones that work for this column.
 *
 * A `defaultValue` backfills only a column the push is adding: PostgreSQL
 * fills `ADD COLUMN … NOT NULL DEFAULT …` for every existing row, but `ALTER
 * COLUMN … SET DEFAULT` touches no row that is already there, so for an
 * existing column that remedy fails exactly as before. When the error does not
 * say which it was (`isNew` null), the default is offered with that caveat.
 *
 * Boot-ensure handles this case — it adds the column nullable and sets NOT NULL
 * only when the table is empty — so a push that dies here is strictly worse
 * than the boot that would have run instead.
 */
export function formatNotNullViolationBanner(
    violation: { table: string; column: string },
    rowCount: number | null,
    isNew: boolean | null = null,
    manager: ProjectPackageManager = detectProjectPackageManager()
): string {
    const { table, column } = violation;
    const rows = rowCount === null
        ? `  "${table}" already holds rows, and none of them has a value for "${column}".\n`
        : `  "${table}" already holds ${rowCount} row${rowCount === 1 ? "" : "s"}, and they have no value for "${column}".\n`;
    const backfill =
        `Backfill by hand first, then push again, with the value between the single quotes:\n` +
        `         ${chalk.gray(backfillCommand(table, column, manager))}\n`;
    const leaveOptional = `Leave it optional — take \`validation.required\` off the property.\n`;
    const defaultLine = (caveat: string) =>
        `Give the property a default, so the push can backfill${caveat}:\n` +
        `         ${chalk.gray(`{ type: "string", defaultValue: "…", validation: { required: true } }`)}\n`;
    const remedies = isNew === false
        ? [backfill, leaveOptional]
        : isNew === true
            ? [defaultLine(""), backfill, leaveOptional]
            : [backfill, defaultLine(" (only if this push adds the column — a default never fills rows that already exist)"), leaveOptional];
    const count = ["", "One way", "Two ways", "Three ways"][remedies.length];
    return (
        `\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
        `  ❌  Cannot make "${table}"."${column}" required: existing rows are null\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
        `\n` +
        rows +
        `  PostgreSQL will not add the NOT NULL until every one of them does.\n` +
        `\n` +
        `  ${count} forward:\n` +
        `\n` +
        remedies.map((r, i) => `    ${i + 1}. ${r}`).join("") +
        `\n` +
        `  ${chalk.gray("Nothing in this push was applied: Atlas applies it as one transaction.")}\n` +
        `  ${chalk.gray("`corabase dev` would have kept the column nullable instead:")}\n` +
        `  ${chalk.gray("boot sets NOT NULL only when it is safe.")}\n` +
        `\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n`
    );
}

/** Atlas refusing to remove a label from an enum — a renamed `enum` option id. */
export function parseEnumLabelDrop(text: string): { label: string; enumType: string } | null {
    const match = /dropping (?:enum )?value "([^"]+)" from enum "([^"]+)" is not supported/.exec(text);
    return match ? { label: match[1], enumType: match[2] } : null;
}

/**
 * Why the two paths disagree, and what retiring an option id actually costs.
 *
 * Boot-ensure adds enum labels and never removes one, so `corabase dev` accepts
 * the very edit that stops `db push` dead. PostgreSQL has no `ALTER TYPE …
 * DROP VALUE`: a label goes only by rewriting the type, which is a data
 * migration and not a schema push.
 */
export function formatEnumLabelDropBanner(drop: { label: string; enumType: string }): string {
    const { label, enumType } = drop;
    return (
        `\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
        `  ❌  "${label}" cannot be removed from the enum "${enumType}"\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
        `\n` +
        `  PostgreSQL has no ALTER TYPE … DROP VALUE. An option id can be added\n` +
        `  to an enum but never taken out of one, so renaming an id reads as a\n` +
        `  removal and a push cannot carry it.\n` +
        `\n` +
        `  ${chalk.yellow("Nothing was applied.")} ${chalk.bold("corabase dev")} accepts this same edit — boot adds\n` +
        `  new labels and never removes one — so the two paths disagree by\n` +
        `  design, and the old label would simply have stayed behind, unused.\n` +
        `\n` +
        `  To keep the id: put "${label}" back and change only its label text.\n` +
        `\n` +
        `  To retire it for real, it is a data migration:\n` +
        `\n` +
        `    1. Add the new id alongside the old one, and push.\n` +
        `    2. Move the rows:  ${chalk.gray(`UPDATE … SET … = '<new>' WHERE … = '${label}';`)}\n` +
        `    3. Rewrite the type, which is what actually drops the label:\n` +
        `       ${chalk.gray("corabase db generate retire_option && corabase db migrate")}\n` +
        `       ${chalk.gray("(a migration can CREATE TYPE …, ALTER TABLE … TYPE … USING, DROP TYPE)")}\n` +
        `\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n`
    );
}

/**
 * The statement Atlas was running when it failed, unescaped.
 *
 * Two spellings, one per phase: the apply quotes it
 * (`executing statement "ALTER TABLE \"public\".\"people\" …;": pq: …`), and
 * the dry-run's analysis does not
 * (`analyzing plan: executing statement: ALTER TABLE "public"."people" …;: pq: …`).
 */
export function parseFailedStatement(text: string): string | null {
    const quoted = /executing statement "((?:[^"\\]|\\.)*)"/.exec(text);
    if (quoted) return quoted[1].replace(/\\(.)/g, "$1");
    const bare = /executing statement: ([\s\S]*?;): pq:/.exec(text);
    return bare ? bare[1] : null;
}

/** `ALTER TABLE "public"."people" …` → `{ schema: "public", table: "people" }`. */
export function failedStatementTable(statement: string): { schema?: string; table: string } | null {
    const ident = String.raw`(?:"((?:[^"]|"")+)"|([A-Za-z_][A-Za-z0-9_$]*))`;
    const match = new RegExp(String.raw`^\s*(?:ALTER\s+TABLE|CREATE\s+UNIQUE\s+INDEX\s+\S+\s+ON)\s+(?:ONLY\s+)?${ident}(?:\.${ident})?`, "i")
        .exec(statement);
    if (!match) return null;
    const first = (match[1] ?? match[2]).replace(/""/g, "\"");
    const second = match[3] ?? match[4];
    return second === undefined
        ? { table: first }
        : { schema: first, table: second.replace(/""/g, "\"") };
}

/** A generated column standing in the way of a retype, as the catalogue has it. */
export interface GeneratedColumnBlocker {
    schema: string;
    table: string;
    /** The generated column. */
    column: string;
    /** The column it reads, which the statement retypes. */
    reads: string;
}

/**
 * PostgreSQL refusing to retype a column a `GENERATED ALWAYS AS … STORED`
 * expression reads (0A000). `db push` moves Corabase's own search columns out of
 * the way before the apply; this is what is left when it could not.
 */
export function parseGeneratedColumnRefusal(text: string): { statement: string | null } | null {
    if (!/cannot alter type of a column used by a generated column/.test(text)) return null;
    return { statement: parseFailedStatement(text) };
}

/**
 * Which generated columns read a column the failed statement retypes — read
 * from the catalogue, because PostgreSQL's DETAIL naming them does not survive
 * Atlas.
 */
async function generatedColumnsBlocking(
    databaseUrl: string | undefined,
    statement: string | null
): Promise<GeneratedColumnBlocker[]> {
    if (!databaseUrl || !statement) return [];
    const target = failedStatementTable(statement);
    if (!target) return [];
    const retyped = [...statement.matchAll(/ALTER\s+(?:COLUMN\s+)?"((?:[^"]|"")+)"\s+(?:SET\s+DATA\s+)?TYPE\b/gi)]
        .map(match => match[1].replace(/""/g, "\""));
    if (retyped.length === 0) return [];
    try {
        const { Client } = await import("pg");
        const client = new Client({ connectionString: databaseUrl, connectionTimeoutMillis: 5000 });
        await client.connect();
        try {
            const res = await client.query<GeneratedColumnBlocker>(`
                SELECT n.nspname AS "schema", c.relname AS "table", gen.attname AS "column", dep.attname AS "reads"
                FROM pg_attrdef ad
                JOIN pg_class c       ON c.oid = ad.adrelid
                JOIN pg_namespace n   ON n.oid = c.relnamespace
                JOIN pg_attribute gen ON gen.attrelid = ad.adrelid AND gen.attnum = ad.adnum
                JOIN pg_depend d      ON d.classid = 'pg_attrdef'::regclass AND d.objid = ad.oid
                                     AND d.refclassid = 'pg_class'::regclass AND d.refobjid = ad.adrelid
                JOIN pg_attribute dep ON dep.attrelid = ad.adrelid AND dep.attnum = d.refobjsubid
                WHERE gen.attgenerated <> '' AND c.relname = $1
                  AND ($2::text IS NULL OR n.nspname = $2) AND dep.attname = ANY($3::text[])
                ORDER BY 1, 2, 3, 4`, [target.table, target.schema ?? null, retyped]);
            return res.rows;
        } finally {
            await client.end();
        }
    } catch {
        return [];
    }
}

/**
 * What to do when a generated column stops a retype.
 *
 * A collection's own search column should never reach this — `db push` drops
 * it before the apply and rebuilds it after — so seeing one named here means
 * that machinery missed it, which is a bug worth a report. Any other generated
 * column is somebody's, with an expression Corabase holds no copy of.
 */
export function formatGeneratedColumnRefusalBanner(
    refusal: { statement: string | null },
    blockers: GeneratedColumnBlocker[]
): string {
    const named = blockers.length > 0
        ? blockers.map(b => `    ${chalk.bold(`${b.schema}.${b.table}.${b.column}`)} reads "${b.reads}"`).join("\n") + "\n\n"
        : refusal.statement
            ? `  The statement:\n    ${chalk.gray(refusal.statement.replace(/\s+/g, " "))}\n\n`
            : "";
    const first = blockers[0];
    const drop = first
        ? `ALTER TABLE "${first.schema}"."${first.table}" DROP COLUMN "${first.column}";`
        : "ALTER TABLE … DROP COLUMN <the generated column>;";
    return (
        `\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
        `  ❌  A generated column reads a column this push retypes\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
        `\n` +
        named +
        `  PostgreSQL will not retype a column while a GENERATED ALWAYS AS …\n` +
        `  STORED expression reads it, and Atlas applies a push as one\n` +
        `  transaction — ${chalk.yellow("nothing in this push was applied.")}\n` +
        `\n` +
        `  A table's ${chalk.bold("search")} column is dropped and rebuilt around the apply\n` +
        `  by the push itself. If that is the column named above, run the push\n` +
        `  again, and please report it: it should not have got this far.\n` +
        `\n` +
        `  Any other generated column is yours. Drop it, push, and put it back\n` +
        `  with its original expression:\n` +
        `\n` +
        `    ${chalk.gray(drop)}\n` +
        `    ${chalk.gray("corabase db push")}\n` +
        `\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n`
    );
}

/**
 * PostgreSQL refusing a retype it has no implicit cast for (42804): `string` →
 * `number`, `time` → `date`, an array back to a string. Atlas reports it from
 * the dry-run's analysis as well as from the apply, so without this a
 * `--dry-run` died with the raw error and showed no plan at all.
 */
export function parseUncastableRetype(text: string): { column: string; type: string; statement: string | null } | null {
    const match = /column "((?:[^"]|"")+)" cannot be cast automatically to type ([^\n(]+?)\s*(?:\(42804\)|$|\n)/m.exec(text);
    if (!match) return null;
    return { column: match[1], type: match[2].trim(), statement: parseFailedStatement(text) };
}

/** The `ALTER … USING` a developer would run, and the other ways past it. Boot's drift report says the same. */
export function formatUncastableRetypeBanner(refusal: { column: string; type: string; statement: string | null }): string {
    const { column, type, statement } = refusal;
    const target = statement ? failedStatementTable(statement) : null;
    const table = target ? `${target.schema ? `"${target.schema}".` : ""}"${target.table}"` : "<table>";
    const quotedColumn = `"${column.replace(/"/g, "\"\"")}"`;
    return (
        `\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
        `  ❌  ${table}.${quotedColumn} cannot be converted to ${type} automatically\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
        `\n` +
        `  The table now declares this column as ${type}, and PostgreSQL has\n` +
        `  no implicit conversion from what the column holds today. Atlas stops\n` +
        `  at the first such statement — ${chalk.yellow("nothing in this push was applied")}, and a\n` +
        `  --dry-run cannot show the rest of the plan until this one is settled.\n` +
        `\n` +
        `  Three ways forward:\n` +
        `\n` +
        `    1. Convert the values yourself, saying how, then push again:\n` +
        `         ${chalk.gray(`ALTER TABLE ${table} ALTER COLUMN ${quotedColumn} TYPE ${type} USING ${quotedColumn}::${type};`)}\n` +
        `       ${chalk.gray("(adjust the USING expression to whatever turns each old value into a new one)")}\n` +
        `    2. Add a new property for the new type, copy the values over with an\n` +
        `       UPDATE, then remove the old property.\n` +
        `    3. Keep the column as it is — put the property's type back, or pin the\n` +
        `       database type with ${chalk.bold("columnType")}.\n` +
        `\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n`
    );
}

/**
 * A unique constraint or index PostgreSQL could not build because the rows
 * already repeat a value (23505). The DETAIL naming the value does not survive
 * Atlas, so the duplicates are read back from the table.
 */
export function parseUniqueBuildFailure(text: string): { index: string; statement: string | null; columns: string[] } | null {
    const match = /could not create unique index "((?:[^"]|"")+)"/.exec(text);
    if (!match) return null;
    const statement = parseFailedStatement(text);
    let columns: string[] = [];
    if (statement) {
        const list = /UNIQUE\s*\(([^)]*)\)/i.exec(statement)
            ?? /\bON\s+(?:ONLY\s+)?(?:"(?:[^"]|"")+"|[A-Za-z_][\w$]*)(?:\.(?:"(?:[^"]|"")+"|[A-Za-z_][\w$]*))?\s*(?:USING\s+\w+\s*)?\(([^)]*)\)/i.exec(statement);
        if (list) {
            columns = [...list[1].matchAll(/"((?:[^"]|"")+)"|([A-Za-z_][\w$]*)/g)]
                .map(m => (m[1] ?? m[2]).replace(/""/g, "\""));
        }
    }
    return { index: match[1], statement, columns };
}

/** Up to five repeated values, read from the database, or `[]` when we cannot say. */
async function duplicateValues(
    databaseUrl: string | undefined,
    target: { schema?: string; table: string } | null,
    columns: string[]
): Promise<{ values: string; count: number }[]> {
    if (!databaseUrl || !target || columns.length === 0) return [];
    const ident = (name: string) => `"${name.replace(/"/g, "\"\"")}"`;
    const table = `${target.schema ? `${ident(target.schema)}.` : ""}${ident(target.table)}`;
    const cols = columns.map(ident).join(", ");
    try {
        const { Client } = await import("pg");
        const client = new Client({ connectionString: databaseUrl, connectionTimeoutMillis: 5000 });
        await client.connect();
        try {
            // Identifiers from the failed statement, quoted; no value is interpolated.
            const res = await client.query<{ values: string; count: number }>(
                `SELECT concat_ws(', ', ${columns.map(c => `${ident(c)}::text`).join(", ")}) AS "values", count(*)::int AS "count"
                 FROM ${table} GROUP BY ${cols} HAVING count(*) > 1 ORDER BY count(*) DESC LIMIT 5`);
            return res.rows;
        } finally {
            await client.end();
        }
    } catch {
        return [];
    }
}

export function formatUniqueBuildFailureBanner(
    failure: { index: string; statement: string | null; columns: string[] },
    duplicates: { values: string; count: number }[]
): string {
    const target = failure.statement ? failedStatementTable(failure.statement) : null;
    const table = target ? `${target.schema ? `"${target.schema}".` : ""}"${target.table}"` : "<table>";
    const cols = failure.columns.length > 0 ? failure.columns.map(c => `"${c}"`).join(", ") : "<column>";
    const listed = duplicates.length > 0
        ? `  Repeated values:\n` + duplicates.map(d => `    ${chalk.bold(d.values)}  ${chalk.gray(`× ${d.count}`)}`).join("\n") + `\n\n`
        : "";
    return (
        `\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
        `  ❌  Cannot make ${table} (${cols}) unique: rows already repeat a value\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
        `\n` +
        listed +
        `  PostgreSQL will not build "${failure.index}" while two rows share a\n` +
        `  value, and Atlas applies a push as one transaction — ${chalk.yellow("nothing in")}\n` +
        `  ${chalk.yellow("this push was applied.")}\n` +
        `\n` +
        `  Find them:\n` +
        `    ${chalk.gray(`SELECT ${cols}, count(*) FROM ${table} GROUP BY ${cols} HAVING count(*) > 1;`)}\n` +
        `\n` +
        `  Then change or delete the repeats and push again, or take ${chalk.bold("unique")} off\n` +
        `  the property.\n` +
        `\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n`
    );
}

/** How many rows a table holds, or `null` when we cannot say. */
async function countRows(databaseUrl: string | undefined, table: string): Promise<number | null> {
    if (!databaseUrl) return null;
    try {
        const { Client } = await import("pg");
        const client = new Client({ connectionString: databaseUrl, connectionTimeoutMillis: 5000 });
        await client.connect();
        try {
            // Identifier interpolation, and it has to be: the name comes from
            // PostgreSQL's own error text, and `count(*)` takes no parameter in
            // that position. Quoted, with any embedded quote doubled.
            const res = await client.query(`SELECT count(*)::int AS n FROM "${table.replace(/"/g, "\"\"")}"`);
            return (res.rows[0] as { n: number } | undefined)?.n ?? null;
        } finally {
            await client.end();
        }
    } catch {
        return null;
    }
}

/**
 * A hand-written generated column reading a column the plan wants to retype or
 * drop.
 *
 * Corabase's own generated columns are dropped and rebuilt around the apply — it
 * holds their definition in `search.sql`. This one it does not: PostgreSQL
 * stores a generated expression only in the catalogue, so dropping it to let
 * the apply through would destroy the only copy. Refuse instead, and say what
 * the operator can do about it.
 */
export function formatForeignGeneratedColumnBanner(
    conflicts: { schema: string; table: string; column: string; blocking: { column: string; kind: string }[] }[]
): string {
    const lines = conflicts.map(c => {
        const reads = c.blocking.map(b => `"${b.column}"`).join(", ");
        return `    ${chalk.bold(`${c.schema}.${c.table}.${c.column}`)} reads ${reads}`;
    });
    const first = conflicts[0];
    return (
        `\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
        `  ❌  A generated column depends on a column this push changes\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n` +
        `\n` +
        lines.join("\n") + `\n` +
        `\n` +
        `  PostgreSQL refuses to retype or drop a column while a GENERATED\n` +
        `  ALWAYS AS … STORED expression reads it, and an Atlas apply is one\n` +
        `  transaction — so this refusal would roll back every other statement\n` +
        `  in the push with it.\n` +
        `\n` +
        `  ${chalk.yellow("Nothing was applied.")} Corabase rebuilds the generated columns it made\n` +
        `  itself (a table's ${chalk.bold("search")} block) around the apply. It has no\n` +
        `  definition for this one, and a dropped generated expression is not\n` +
        `  recoverable from anywhere but your own migration.\n` +
        `\n` +
        `  Drop it, push, and put it back:\n` +
        `\n` +
        `    ${chalk.gray(`ALTER TABLE "${first.schema}"."${first.table}" DROP COLUMN "${first.column}";`)}\n` +
        `    ${chalk.gray("corabase db push")}\n` +
        `    ${chalk.gray("-- then re-create the column with its original expression")}\n` +
        `\n` +
        `  Or declare it through a ${chalk.bold("search")} block, and Corabase will own it.\n` +
        `\n` +
        `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n`
    );
}

/**
 * The remedy for an Atlas invocation that failed, or `null`.
 *
 * Scoped by the invocation, because the same database state means different
 * things to different subcommands: "already exists" under `migrate apply` wants
 * a baseline, while under `schema apply` it is a genuine conflict.
 */
export async function diagnoseAtlasFailure(context: {
    domain: string;
    args: string[];
    stderr: string;
    databaseUrl?: string;
    /** The newest migration version on disk, named in the baseline remedy. */
    latestMigrationVersion?: string | null;
    /** DATABASE_URL is the managed development database (PGlite). */
    managedDatabase?: boolean;
}): Promise<string | null> {
    const { domain, args, stderr, databaseUrl } = context;

    if (parseConnectionEof(stderr)) return formatConnectionEofBanner(context.managedDatabase === true);

    if (domain === "migrate" && args.includes("apply")) {
        const provisioned = parseAlreadyProvisioned(stderr);
        if (provisioned) {
            return formatBaselineRemedy(
                context.latestMigrationVersion ?? null,
                provisioned.object,
                parseFailedMigrationVersion(stderr)
            );
        }
    }

    if (domain === "schema" && args.includes("apply")) {
        const enumDrop = parseEnumLabelDrop(stderr);
        if (enumDrop) return formatEnumLabelDropBanner(enumDrop);

        const notNull = parseNotNullViolation(stderr);
        if (notNull) {
            return formatNotNullViolationBanner(notNull, await countRows(databaseUrl, notNull.table), notNullColumnIsNew(stderr, notNull.column));
        }

        const uncastable = parseUncastableRetype(stderr);
        if (uncastable) return formatUncastableRetypeBanner(uncastable);

        const unique = parseUniqueBuildFailure(stderr);
        if (unique) {
            const target = unique.statement ? failedStatementTable(unique.statement) : null;
            return formatUniqueBuildFailureBanner(unique, await duplicateValues(databaseUrl, target, unique.columns));
        }

        const generated = parseGeneratedColumnRefusal(stderr);
        if (generated) {
            return formatGeneratedColumnRefusalBanner(generated, await generatedColumnsBlocking(databaseUrl, generated.statement));
        }
    }

    return null;
}
