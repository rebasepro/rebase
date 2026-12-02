import type { Context, ErrorHandler } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { HonoEnv } from "./types";
import { logger } from "../utils/logger";
import { hostEnv } from "../utils/host";
import { closedDatabaseName, warnIfDatabaseClosed } from "./closed-database";
import { noteDbConnectionError } from "../metrics/db-connection-errors";

/**
 * A stale caller's schema stamp, as the cause of the error it explains.
 *
 * `createSchemaDriftDetector` puts the two stamps on the context when a request
 * carries an `x-corabase-schema` older than this backend's. It lives next door;
 * this half is here because `errors.ts` is in the graph of
 * `@corabase/server/functions` and may not reach `@corabase/types` at runtime.
 */
function schemaDriftCause(drift: { client: string; server: string } | undefined): {
    code: string;
    message: string;
    clientSchema: string;
    serverSchema: string;
} | undefined {
    if (!drift) return undefined;
    return {
        code: "SCHEMA_DRIFT",
        message:
            `This client was generated against schema ${drift.client}; this backend serves `
            + `${drift.server}. If the field named above was renamed or removed, regenerate the `
            + "SDK (`cora generate-sdk`) and rebuild.",
        clientSchema: drift.client,
        serverSchema: drift.server
    };
}

/** Tracks whether we've already shown the doctor hint (once per process). */
let _schemaDriftHinted = false;

/**
 * The schema-drift remedy, in the words that work on *this* database.
 *
 * On the managed development database boot applies additive changes, so
 * restarting `cora dev` is the first fix there, and `cora db push` — which
 * plans against a throwaway database of its own — applies what boot leaves
 * alone. Elsewhere the push or the migrations are the fix, and a deployed
 * runtime applies the schema at boot, so the remedy has to know which database
 * is under this run.
 *
 * `CORABASE_DEV_DATABASE_KIND` is set by the CLI from the database it resolved,
 * the same variable `cora schema generate`'s closing line already branches
 * on. Absent — a deployed backend, a container, anything not started by
 * `cora dev` — the answer is the general one.
 */
export function schemaDriftRemedy(): { short: string; lines: string[] } {
    if (hostEnv().CORABASE_DEV_DATABASE_KIND === "managed") {
        return {
            short: "Restart `cora dev` — boot applies additive schema changes to the managed database — " +
                "or run `cora db push` for a change boot leaves alone.",
            lines: [
                "  Quick fixes (managed development database):",
                "    restart `cora dev`   boot applies additive changes",
                "    cora db push         applies what boot leaves alone",
                "                           (a drop or a retype; it asks first)",
                "    cora doctor          full 3-way drift report"
            ]
        };
    }

    return {
        short: "Run `cora db push` to sync your schema, or `cora db migrate` to apply pending migrations.",
        lines: [
            "  Quick fixes (local dev, against DATABASE_URL):",
            "    cora db push        sync schema to database (dev)",
            "    cora db migrate     apply pending migrations (prod)",
            "    cora doctor         full 3-way drift report",
            "",
            "  Managed cloud: the runtime applies schema + RLS at boot",
            "  (CORABASE_MIGRATE_ON_BOOT); redeploy rather than db push,",
            "  which cannot reach the tenant database."
        ]
    };
}

/** Shape of Postgres / network errors with diagnostic codes */
export interface PgLikeError {
    code?: string;
    address?: string;
    port?: number;
    message?: string;
    table?: string;
    column?: string;
    schema?: string;
    detail?: string;
    hint?: string;
    constraint?: string;
}

/** 5-character SQLSTATE, e.g. `42501`, `23505`. */
const SQLSTATE_RE = /^[0-9A-Z]{5}$/;

/**
 * What SQLSTATE 25006 means here, in the only terms that help the author fix it.
 *
 * Every request-scoped read runs `withTransaction(..., { accessMode: "read
 * only" })`, so a write attempted anywhere under it — including from a
 * `context.data` call inside an `afterRead` callback — is refused by Postgres
 * rather than by us. The callback name is in the message because that is the
 * file the reader has to open, and nothing else on a read path can raise this.
 */
const READ_ONLY_TRANSACTION_MESSAGE =
    "An `afterRead` callback tried to write. Request-scoped reads run in a READ ONLY " +
    "transaction, so neither the callback nor anything it calls (context.data included) " +
    "may write. Move the write outside the read: enqueue a background job, or use " +
    "`corabase.dataAsAdmin` from a job or a custom function.";

/**
 * Walk the cause chain for the underlying database error, identified by a
 * 5-char SQLSTATE `code`. Drizzle wraps the pg error in `.cause`, and route
 * code sometimes wraps drizzle again, so the real error may sit several
 * levels down.
 */
export function extractDbError(error: unknown, depth = 0): PgLikeError | null {
    if (!error || typeof error !== "object" || depth > 8) return null;
    const e = error as PgLikeError & { cause?: unknown };
    if (typeof e.code === "string" && SQLSTATE_RE.test(e.code)) return e;
    if (e.cause && typeof e.cause === "object") return extractDbError(e.cause, depth + 1);
    return null;
}

/**
 * Did the database refuse a value as unreadable for its column's type —
 * SQLSTATE class 22, anywhere down the cause chain?
 *
 * For a lookup by an id the caller supplied, that is an answer rather than a
 * failure: `abc` against a UUID key names no row, exactly as a well-formed id
 * nobody has does.
 */
export function isDataException(error: unknown): boolean {
    return extractDbError(error)?.code?.startsWith("22") === true;
}

/**
 * The two ways a request fails before it ever reaches the database, read off
 * the cause chain by pg-pool's own wording (it sets no code on either).
 *
 * - `timeout exceeded when trying to connect` — every pooled connection was
 *   busy for the whole of `connectionTimeoutMillis`. pg-pool raises it only
 *   from its wait queue, so it means the pool is exhausted: slow queries
 *   holding connections, or `DB_POOL_MAX` too small for the load.
 * - `Connection terminated due to connection timeout` — a fresh connection
 *   took longer than that to open: the database is slow or far away.
 *
 * Either is load, not a fault. Answered as a 500 they read as a crash and gave
 * a client nothing to back off on; as a 503 with `Retry-After` the SDK's
 * existing retry path takes them (`offline-connectivity.ts`).
 */
const POOL_FAILURES: ReadonlyArray<{ message: string; code: "DB_POOL_EXHAUSTED" | "DB_CONNECT_TIMEOUT" }> = [
    { message: "timeout exceeded when trying to connect", code: "DB_POOL_EXHAUSTED" },
    { message: "Connection terminated due to connection timeout", code: "DB_CONNECT_TIMEOUT" }
];

function poolFailureOf(error: unknown, depth = 0): "DB_POOL_EXHAUSTED" | "DB_CONNECT_TIMEOUT" | undefined {
    if (!error || typeof error !== "object" || depth > 8) return undefined;
    const message = Reflect.get(error, "message");
    if (typeof message === "string") {
        const match = POOL_FAILURES.find(failure => message === failure.message);
        if (match) return match.code;
    }
    return poolFailureOf(Reflect.get(error, "cause"), depth + 1);
}

/** Seconds a client is asked to wait after a pool failure — one pool timeout's worth is too long to make a person wait. */
const POOL_RETRY_AFTER_SECONDS = 1;

/**
 * SQLSTATEs that mean the database server has no connection to give:
 * `53300` too many connections (`max_connections`, or a role's or database's
 * own limit), `53400` a configuration limit such as that one exceeded. Like an
 * exhausted pool, this is load rather than a fault, one level further down —
 * every process connecting to the database is competing for the same slots,
 * which is what an autoscaled app tier does to a database with no pooler in
 * front of it.
 */
function connectionLimitOf(dbError: PgLikeError | null): "53300" | "53400" | undefined {
    return dbError?.code === "53300" || dbError?.code === "53400" ? dbError.code : undefined;
}

/** Seconds a client is asked to wait when the server is out of connections. */
const CONNECTION_LIMIT_RETRY_AFTER_SECONDS = 2;

/**
 * SQLSTATEs that mean the database dropped or refused the connection, not
 * that it judged the statement: class 08 (connection exception), and the
 * three shutdown codes — `57P01` a server shutting down or an administrator
 * ending the session, `57P02` a crash restart, `57P03` a server still
 * starting.
 */
const UNREACHABLE_SQLSTATES = new Set(["57P01", "57P02", "57P03"]);

/**
 * What node-postgres says when the socket under a client closed, in the words
 * it sets no code on.
 */
const CONNECTION_LOST_MESSAGES = new Set([
    "Connection terminated unexpectedly",
    "Client has encountered a connection error and is not queryable"
]);

/** The socket failures Node raises when a host cannot be reached or drops the connection. */
const SOCKET_FAILURE_CODES = new Set([
    "ECONNREFUSED", "ECONNRESET", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "ETIMEDOUT", "EPIPE"
]);

/**
 * A Node socket failure: one of {@link SOCKET_FAILURE_CODES} on an error the
 * runtime raised for a system call, or the `AggregateError` `net` raises when
 * every address a host resolved to failed that way.
 */
function isSocketFailure(error: object, depth = 0): boolean {
    const code = Reflect.get(error, "code");
    if (typeof code === "string" && SOCKET_FAILURE_CODES.has(code) && typeof Reflect.get(error, "syscall") === "string") {
        return true;
    }
    const inner = Reflect.get(error, "errors");
    return depth < 2 && Array.isArray(inner) && inner.length > 0 &&
        inner.every(item => typeof item === "object" && item !== null && isSocketFailure(item, depth + 1));
}

/**
 * Did the request fail because the database could not be reached at all — not
 * because it refused the statement, and not because some other service is down?
 *
 * Read off the error the database driver raised, wherever it sits in the cause
 * chain:
 *
 * - a SQLSTATE that means the connection was refused or dropped (class `08`,
 *   `57P01`–`57P03`). The database's own word, so it settles the question
 *   either way: a SQLSTATE of any other class is the database answering;
 * - node-postgres's own sentence for a socket that closed under a query;
 * - a socket failure (`ECONNREFUSED`, `ENOTFOUND`, …), but only where it can
 *   only be the database's: thrown as it is, which is how node-postgres hands
 *   back a pool connection it could not open, or as the cause of a failed
 *   Drizzle query (the wrapper that carries the statement). Under any other
 *   wrapper it belongs to another client: `fetch failed` is a `fetch()` to
 *   some other host, and an S3 call that cannot connect carries the AWS SDK's
 *   `$metadata`. Answering those "the database is unreachable" would send an
 *   operator to a database that is fine.
 */
export function isDatabaseUnreachable(error: unknown): boolean {
    if (typeof error !== "object" || error === null) return false;

    // Ahead of the SQLSTATE read below, which takes 55000 for the database
    // answering: closed to new connections, it cannot serve the request at all.
    if (closedDatabaseName(error) !== null) return true;

    const reported = databaseReport(error);
    if (reported !== undefined) return reported;

    const socketFailureOf = (candidate: unknown): boolean =>
        typeof candidate === "object" && candidate !== null &&
        isSocketFailure(candidate) && Reflect.get(candidate, "$metadata") === undefined;
    if (socketFailureOf(error)) return true;
    return typeof Reflect.get(error, "query") === "string" && socketFailureOf(Reflect.get(error, "cause"));
}

/**
 * What the database itself said about the connection, down the cause chain:
 * `true` for a lost or refused connection, `false` for a SQLSTATE that is the
 * database answering, `undefined` when nothing on the chain is the database's.
 */
function databaseReport(error: object, depth = 0): boolean | undefined {
    const code = Reflect.get(error, "code");
    // `EPIPE` has a SQLSTATE's shape, and is a socket's.
    if (typeof code === "string" && SQLSTATE_RE.test(code) && !SOCKET_FAILURE_CODES.has(code)) {
        return code.startsWith("08") || UNREACHABLE_SQLSTATES.has(code);
    }
    const message = Reflect.get(error, "message");
    if (typeof message === "string" && CONNECTION_LOST_MESSAGES.has(message)) return true;
    const cause = Reflect.get(error, "cause");
    return depth < 8 && typeof cause === "object" && cause !== null ? databaseReport(cause, depth + 1) : undefined;
}

/**
 * The operator's half of a connection that failed — to the database, or to a
 * service a request called — in a few words: the socket failure and the host
 * it names (`ECONNREFUSED at 127.0.0.1:5432`), or what the database or its
 * client said about the connection.
 */
function describeConnectionFailure(error: unknown, depth = 0): string {
    if (typeof error !== "object" || error === null || depth > 8) return "the connection failed";
    const code = Reflect.get(error, "code");
    const message = Reflect.get(error, "message");
    if (typeof code === "string" && SOCKET_FAILURE_CODES.has(code)) {
        const address = Reflect.get(error, "address");
        const port = Reflect.get(error, "port");
        const hostname = Reflect.get(error, "hostname");
        if (address !== undefined) return `${code} at ${String(address)}${port !== undefined ? `:${String(port)}` : ""}`;
        if (typeof hostname === "string") return `${code} for ${hostname}`;
    }
    if (typeof message === "string" && (CONNECTION_LOST_MESSAGES.has(message) ||
        (typeof code === "string" && (code.startsWith("08") || UNREACHABLE_SQLSTATES.has(code))))) {
        return typeof code === "string" ? `${message} (${code})` : message;
    }
    const inner = Reflect.get(error, "errors");
    if (Array.isArray(inner) && inner.length > 0) return describeConnectionFailure(inner[0], depth + 1);
    const cause = Reflect.get(error, "cause");
    if (typeof cause === "object" && cause !== null) return describeConnectionFailure(cause, depth + 1);
    return typeof code === "string" ? code : "the connection failed";
}

/**
 * Is there a Node socket failure under this error, anywhere down its cause
 * chain?
 *
 * Asked only once {@link isDatabaseUnreachable} has said no, so what it finds
 * belongs to another service: a `fetch()` to some other host (`fetch failed`,
 * its `cause` the socket's error), an S3 call that cannot connect (the AWS SDK
 * hands back the socket's own error with `$metadata` on it), or anything else
 * wrapping one. An error that only carries a socket code, with no system call
 * behind it, is not one.
 */
function hasUpstreamSocketFailure(error: unknown, depth = 0): boolean {
    if (typeof error !== "object" || error === null || depth > 8) return false;
    return isSocketFailure(error) || hasUpstreamSocketFailure(Reflect.get(error, "cause"), depth + 1);
}

/** What a caller is told when a service the request needs cannot be reached. The host stays in the log. */
const UPSTREAM_UNAVAILABLE_MESSAGE =
    "A service this request depends on could not be reached, so it was not served. Retry shortly.";

/** What a caller is told when the database cannot be reached. Retryable, and not about them. */
export const DATABASE_UNAVAILABLE_MESSAGE =
    "The database could not be reached, so this request was not served. " +
    "Retry shortly; if it keeps happening, the server's database is down or unreachable from it.";

/** Seconds a client is asked to wait before retrying a request the database could not be reached for. */
const DATABASE_RETRY_AFTER_SECONDS = 5;

/** The operator's line for an unreachable database, at most once a minute — see {@link warnPoolFailure}. */
let lastUnreachableWarningAt = 0;

function warnDatabaseUnreachable(detail: string): void {
    const now = Date.now();
    if (now - lastUnreachableWarningAt < POOL_WARNING_INTERVAL_MS) return;
    lastUnreachableWarningAt = now;
    logger.error(
        `❌ The database is unreachable (${detail}), so requests that need it are answered 503 DATABASE_UNAVAILABLE. ` +
        "Check that it is running and that this server can reach it; requests recover on their own once it is back. " +
        "Not repeated for a minute."
    );
}

/**
 * The operator's line, at most once a minute. A pool that is exhausted is
 * exhausted for every request at once, and a line per request buries the one
 * thing to do about it.
 */
const POOL_WARNING_INTERVAL_MS = 60_000;
let lastPoolWarningAt = 0;

let lastConnectionLimitWarningAt = 0;

function warnConnectionLimit(sqlState: string): void {
    const now = Date.now();
    if (now - lastConnectionLimitWarningAt < POOL_WARNING_INTERVAL_MS) return;
    lastConnectionLimitWarningAt = now;
    logger.warn(
        `⚠️ The database server refused a connection (SQLSTATE ${sqlState}): it is out of connections, so ` +
        "requests are answered 503. Every process connecting to it shares max_connections — lower DB_POOL_MAX " +
        "(or cap it with CORABASE_DB_POOL_MAX) across instances, put a pooler in front of the database " +
        "(DATABASE_POOLED), or raise max_connections. Not repeated for a minute."
    );
}

function warnPoolFailure(code: "DB_POOL_EXHAUSTED" | "DB_CONNECT_TIMEOUT"): void {
    const now = Date.now();
    if (now - lastPoolWarningAt < POOL_WARNING_INTERVAL_MS) return;
    lastPoolWarningAt = now;
    logger.warn(code === "DB_POOL_EXHAUSTED"
        ? "⚠️ Database pool exhausted: every connection stayed busy for DB_POOL_CONNECT_TIMEOUT, so requests " +
          "are answered 503. Raise DB_POOL_MAX (default 20; DB_POOL_MAX__<KEY> for another data source), or " +
          "find the slow queries or long transactions holding connections. Not repeated for a minute."
        : "⚠️ Opening a database connection took longer than DB_POOL_CONNECT_TIMEOUT, so requests are " +
          "answered 503. The database is slow to accept connections or far away. Not repeated for a minute.");
}

/**
 * Extract the missing table or column name from a PG error.
 * PG 42P01 messages look like: 'relation "my_table" does not exist'
 * PG 42703 messages look like: 'column "my_col" does not exist' or 'column my_table.my_col does not exist'
 */
function extractMissingIdentifier(pgMessage?: string): string | null {
    if (!pgMessage) return null;
    // Match quoted identifier: relation "xxx" / column "xxx"
    const quoted = pgMessage.match(/(?:relation|column|table)\s+"([^"]+)"/i);
    if (quoted) return quoted[1];
    // Match unquoted: column table.col does not exist
    const unquoted = pgMessage.match(/(?:relation|column|table)\s+([\w.]+)\s+does not exist/i);
    if (unquoted) return unquoted[1];
    return null;
}

/**
 * The sentence a `INVALID_FILTER_VALUE` answer carries.
 *
 * Built from Postgres's own wording rather than passed through, because the
 * driver hands the whole failed statement over as `error.message` and this one
 * goes to the caller in production too. What is quoted back is the type name
 * and the literal the caller themselves sent — never a table, a column list or
 * a statement.
 *
 * The three shapes are the ones a filter actually produces: an unparseable
 * literal (22P02, `?id=eq.abc`), a value outside an enum's labels (22P02 with
 * different wording), and a number past the column type's range (22003). A
 * fourth SQLSTATE in class 22 lands on the general sentence, which still says
 * the useful thing: it is the value that is wrong, not the server.
 */
function describeDataException(dbError?: PgLikeError): string {
    const message = dbError?.message ?? "";
    const column = dbError?.column ? ` for column "${dbError.column}"` : "";

    // `eq.null` compares against the four-character string — it has to, or a
    // text column could not be searched for it — so on any other type it lands
    // here. The caller almost always meant the null test, so say its spelling.
    const nullHint = (literal: string) => literal.toLowerCase() === "null"
        ? " To match rows where it is empty, filter with `isnull.null` (`[\"is-null\", null]` as a JSON tuple)."
        : "";

    const syntax = message.match(/invalid input syntax for type ([\w ]+): "(.*)"/);
    if (syntax) return `"${syntax[2]}" is not a valid ${syntax[1]}${column}.${nullHint(syntax[2])}`;

    const enumValue = message.match(/invalid input value for enum ([\w."]+): "(.*)"/);
    if (enumValue) return `"${enumValue[2]}" is not one of the values of ${enumValue[1]}${column}.${nullHint(enumValue[2])}`;

    const range = message.match(/value "(.*)" is out of range for type ([\w ]+)/);
    if (range) return `"${range[1]}" is out of range for ${range[2]}${column}.`;

    return `A value in this request could not be read as the type of the column it was compared against${column}.`;
}

/**
 * Standardized API error class.
 * Throw this from any route handler — the errorHandler middleware
 * will format it into `{ error: { message, code, details? } }`.
 */
export class ApiError extends Error {
    public readonly statusCode: number;
    public readonly code: string;
    public readonly details?: unknown;
    /**
     * Whether this outcome is a routine part of normal operation rather than
     * something an operator should look at. Expected errors log at debug; every
     * other operational error logs at warn.
     *
     * The motivating case is `POST /auth/refresh` with no session: clients
     * refresh on page load before they know whether one exists, so every
     * anonymous page view is a 401 — correct, and not worth a warning line.
     *
     * The other class is a caller-caused 4xx that never reached the database: a
     * mistyped filter operator, sort direction or limit, a request for a
     * collection that does not exist. Nothing on this server is wrong, and the
     * response body has already told the caller what to fix — while one client
     * holding a stale name would otherwise write a warning per request, forever,
     * until the level means nothing. See `api/rest/query-parser.ts`.
     *
     * A third is the 404 of a data read by id: the SDK's `findById` answers it
     * as `null`, and looking up a row that may not exist is what it is for.
     * See `entityNotFound` in `api/rest/api-generator.ts`.
     *
     * What stays at warn is anything that says something about the *server*:
     * a schema that has drifted from the code, a permission the database
     * refused, a dependency that failed. Those are 4xx too, and they are still
     * incidents.
     */
    public readonly expected: boolean;

    constructor(statusCode: number, code: string, message: string, details?: unknown, expected = false) {
        super(message);
        this.name = "ApiError";
        this.statusCode = statusCode;
        this.code = code;
        this.details = details;
        this.expected = expected;
    }

    // ── Factory methods ──────────────────────────────────────────────

    static badRequest(message: string, code = "BAD_REQUEST", details?: unknown): ApiError {
        return new ApiError(400, code, message, details);
    }

    static unauthorized(message: string, code = "UNAUTHORIZED"): ApiError {
        return new ApiError(401, code, message);
    }

    /**
     * A 401 that is a normal outcome, not an incident — logged at debug.
     * See {@link ApiError.expected}.
     */
    static unauthenticated(message: string, code = "UNAUTHORIZED"): ApiError {
        return new ApiError(401, code, message, undefined, true);
    }

    static forbidden(message: string, code = "FORBIDDEN"): ApiError {
        return new ApiError(403, code, message);
    }

    static notFound(message: string, code = "NOT_FOUND"): ApiError {
        return new ApiError(404, code, message);
    }

    /**
     * `details` because a 409 is usually a `23505`, and the one thing the
     * caller needs is *which field* collided. The column name goes in; the
     * value never does — see `pgFieldViolations`.
     */
    static conflict(message: string, code = "CONFLICT", details?: unknown): ApiError {
        return new ApiError(409, code, message, details);
    }

    static internal(message: string, code = "INTERNAL_ERROR"): ApiError {
        return new ApiError(500, code, message);
    }

    static serviceUnavailable(message: string, code = "SERVICE_UNAVAILABLE"): ApiError {
        return new ApiError(503, code, message);
    }

    /**
     * `503 DATABASE_UNAVAILABLE`: the database could not be reached. What
     * every door answers then — the data API, sign-in, the admin routes and
     * the realtime socket — so a client sees one retryable answer, sent with
     * `Retry-After`, rather than a permission failure or a crash.
     *
     * @see isDatabaseUnreachable
     */
    static databaseUnavailable(message = DATABASE_UNAVAILABLE_MESSAGE): ApiError {
        return new ApiError(503, "DATABASE_UNAVAILABLE", message);
    }
}

/**
 * Canonical error response shape:
 * `{ error: { message: string, code: string, details?: unknown } }`
 */
export interface ErrorResponse {
    error: {
        message: string;
        code: string;
        details?: unknown;
        /** Request correlation ID for tracing (echoes X-Request-ID). */
        requestId?: string;
        /**
         * Why this request was going to fail whatever it asked for.
         *
         * Only `SCHEMA_DRIFT` today: the caller's `x-corabase-schema` stamp is
         * older than this backend's, so a 400 naming an unknown field is very
         * likely a rename the client has not regenerated for. The error itself
         * is unchanged — this explains it, it does not cause it.
         */
        cause?: {
            code: string;
            message: string;
            clientSchema: string;
            serverSchema: string;
        };
    };
}

/**
 * General shape of errors that flow through the API error handler.
 * Extends Error with optional HTTP status, error code, and details.
 */
export interface CorabaseApiError extends Error {
    statusCode?: number;
    code?: string;
    details?: unknown;
}

/**
 * The answer an error chose for itself, read the same way at every door.
 *
 * @see declaredErrorAnswer
 */
export interface DeclaredErrorAnswer {
    /** The HTTP status the error carries. A socket frame has no slot for it. */
    status: number;
    code: string;
    message: string;
    details?: unknown;
    /** See {@link ApiError.expected}: log it at debug, not warn. */
    expected: boolean;
}

/**
 * The status, code and message an error carries as its own answer — or
 * `undefined` for an error that carries none, which is a server fault and gets
 * masked.
 *
 * Two classes carry one. The server's `ApiError`, and `CorabaseApiError` (or its
 * `CorabaseClientError` subclass) from `@corabase/types` once it has a status.
 * The second is the browser-safe class: a `config/collections/*.ts` file is
 * bundled into the admin SPA and cannot import this package, so it is what a
 * collection callback throws, and what a callback refusal becomes —
 * `callbackRefusal` returns one, and `toCallbackError` wraps anything thrown
 * that does not already carry a status.
 *
 * One function because several doors turn an error into an answer: the REST
 * error handler, the two WebSocket servers, and the Postgres realtime
 * subscriptions. Each used to list the classes it recognised by hand. The
 * sockets listed only `ApiError`, so a `beforeDelete` veto that REST
 * answered as 400 `CALLBACK_REJECTED` with the author's message reached the
 * admin panel — which writes through the socket — as `INTERNAL_ERROR`, and in
 * production as "An unexpected error occurred".
 *
 * Matched by name as well as `instanceof`: a monorepo can resolve two copies of
 * a package, and `instanceof` is false across them. Name matching is also why
 * this file needs no runtime import of `@corabase/types`, which it may not
 * have — it is in the graph of `@corabase/server/functions`.
 */
export function declaredErrorAnswer(error: unknown): DeclaredErrorAnswer | undefined {
    if (error === null || typeof error !== "object") return undefined;
    const e = error as { name?: unknown; message?: unknown; code?: unknown; details?: unknown; statusCode?: unknown; status?: unknown };

    let status: number | undefined;
    if (error instanceof ApiError || e.name === "ApiError") {
        status = typeof e.statusCode === "number" ? e.statusCode : undefined;
    } else if (typeof e.name === "string" && /^Corabase(Api|Client)Error$/.test(e.name)) {
        // It spells its status `status`; `statusCode` wins when both are set.
        status = typeof e.statusCode === "number" ? e.statusCode
            : typeof e.status === "number" ? e.status
                : undefined;
        // Without a status it has not chosen an answer — `CorabaseClientError`
        // is also raised for plain logic errors — so it is not one here.
        if (status === undefined) return undefined;
    } else {
        return undefined;
    }

    return {
        status: status || 500,
        code: typeof e.code === "string" && e.code ? e.code : "INTERNAL_ERROR",
        message: typeof e.message === "string" ? e.message : String(e.message ?? ""),
        ...(e.details !== undefined && { details: e.details }),
        expected: error instanceof ApiError && error.expected
    };
}

// `isCorabaseApiError` was here. It read `return error instanceof Error`, so it
// answered yes to every error while being named and used as though it
// discriminated — the create and update handlers guarded a "classify this as
// BAD_REQUEST" branch on it, and an unreachable database was therefore reported
// to callers as a bad request. Deleted rather than repaired: the shape it
// claimed to test is not decidable from an `Error`, and the layer that does
// know — the driver, which holds the SQLSTATE — raises a real `ApiError`.

/**
 * Leave the code and the message where the request log will find them.
 *
 * A failed request used to produce two lines, each holding half of it: this
 * handler had the code and the diagnosis, `requestLogger` had the user, the
 * collection, the status and the latency. Correlating them meant matching on
 * the request id — which only one of them printed reliably — and the pair cost
 * twice the volume for less than one line's worth of meaning.
 */
function handOffToRequestLog(c: Context<HonoEnv>, code: string, message: string, expected = false): void {
    if (typeof c.set !== "function") return;
    c.set("errorSummary", { code, message, expected });
}

/**
 * Is a request line coming for this request?
 *
 * `requestLogger` claims it before the handler runs, so by the time an error
 * reaches here the answer is already known. When nothing claimed it — a router
 * a project mounted onto its own Hono app, a test driving `app.fetch`
 * directly — this handler stays the only thing that would report the failure,
 * so it still writes its own line. Silence is the one outcome neither half may
 * produce.
 */
function requestWillBeLogged(c: Context<HonoEnv>): boolean {
    return typeof c.get === "function" && c.get("requestLogged") === true;
}

/**
 * Hono error-handling middleware (`app.onError`).
 * Converts any error into the canonical `{ error: { message, code } }` shape.
 */
export const errorHandler: ErrorHandler<HonoEnv> = (err, c) => {
    // Typecast custom error properties
    const error: CorabaseApiError = err;
    const reqId = typeof c.get === "function" ? c.get("requestId") : undefined;

    /* A stale SDK, named on the errors it explains.

       400 and 404 only: those are what a renamed or removed field produces —
       an unknown filter field is a 400, a collection gone from under its slug
       is a 404 — and they are the two a caller can act on by regenerating.
       Attaching it to a 500 would be noise, since a server fault has nothing to
       do with how old the caller's schema is. */
    const driftFor = (status: number) =>
        (status === 400 || status === 404) && typeof c.get === "function"
            ? schemaDriftCause(c.get("schemaDrift"))
            : undefined;

    // An error that chose its own answer — `ApiError`, or the browser-safe
    // `CorabaseApiError` a collection callback throws. The same predicate the
    // WebSocket servers use; see `declaredErrorAnswer`.
    const answer = declaredErrorAnswer(error);
    if (answer) {
        // Operational errors — log at warn, unless the error declares itself a
        // routine outcome (see ApiError.expected), which would otherwise put a
        // warning in the log for every anonymous page view.
        handOffToRequestLog(c, answer.code, answer.message, answer.expected);
        if (answer.code === "DATABASE_UNAVAILABLE") c.header("Retry-After", String(DATABASE_RETRY_AFTER_SECONDS));
        if (!requestWillBeLogged(c)) {
            const line = `[API] ${c.req.method} ${c.req.path} → ${answer.status} ${answer.code}: ${answer.message}` +
                (reqId ? ` [${reqId}]` : "");
            if (answer.expected) {
                logger.debug(line);
            } else {
                logger.warn(`⚠️ ${line}`);
            }
        }
        const apiErrorDrift = driftFor(answer.status);
        return c.json({
            error: {
                message: answer.message,
                code: answer.code,
                ...(answer.details !== undefined && { details: answer.details }),
                ...(reqId && { requestId: reqId }),
                ...(apiErrorDrift && { cause: apiErrorDrift })
            }
        } satisfies ErrorResponse, answer.status as ContentfulStatusCode);
    }

    // A body that is not JSON, read with `c.req.json()` — every auth and admin
    // route reads its body that way. It threw a bare `SyntaxError`, which
    // landed here as a 500 logged with a stack: a server fault for the
    // caller's typo, where the data API (which parses its own body) answered
    // 400. Mapped once, here, rather than at each of forty call sites.
    if (err instanceof SyntaxError && /JSON/i.test(err.message)) {
        handOffToRequestLog(c, "INVALID_JSON", "Invalid JSON body");
        return c.json({
            error: {
                message: "Invalid JSON body",
                code: "INVALID_JSON",
                ...(reqId && { requestId: reqId })
            }
        } satisfies ErrorResponse, 400);
    }

    // Hono's own refusals (`hono/csrf`, a middleware's `throw new HTTPException(403)`)
    // spell their status `status`, and this handler read only `statusCode`, so
    // each went out as a 500 — a refusal reported as a server fault. Matched by
    // shape: hono sets no `name` on it, and two copies of hono can be
    // resolved in one graph, where `instanceof` is false.
    const httpStatus = honoHttpExceptionStatus(err);
    if (httpStatus !== undefined && httpStatus >= 400 && httpStatus < 500) {
        const httpCode = HTTP_EXCEPTION_CODES[httpStatus] ?? `HTTP_${httpStatus}`;
        const httpMessage = err.message || httpCode;
        handOffToRequestLog(c, httpCode, httpMessage);
        return c.json({
            error: {
                message: httpMessage,
                code: httpCode,
                ...(reqId && { requestId: reqId })
            }
        } satisfies ErrorResponse, httpStatus as ContentfulStatusCode);
    }

    let statusCode = error.statusCode || codeToStatus(error.code) || 500;
    let code = error.code || "INTERNAL_ERROR";

    // Handle DB connection and specific system errors for better logging
    let logMessage = error.message;

    // Resolve the actual cause — Node's net module wraps dual-stack failures
    // in an AggregateError whose inner errors carry the real address/port.
    let resolvedCause: PgLikeError | undefined;
    if (error.cause && typeof error.cause === "object" && error.cause !== null && "code" in error.cause) {
        const cause = error.cause as PgLikeError & { errors?: PgLikeError[] };
        if (cause.code === "ECONNREFUSED" && !cause.address && Array.isArray(cause.errors)) {
            // AggregateError — pick the first inner error that has address info
            resolvedCause = cause.errors.find(e => e.address) || cause;
        } else {
            resolvedCause = cause;
        }
    }

    // The real database error may sit several levels down the cause chain.
    // Losing it turns a precise failure (e.g. an RLS denial) into an opaque
    // "Failed query: …" 500 that is undiagnosable without direct DB access.
    const dbError = extractDbError(error);
    const poolFailure = dbError ? undefined : poolFailureOf(error);
    // Ahead of every SQLSTATE arm below: `57P01` is a SQLSTATE too, and it
    // says the connection is gone, not that the statement was wrong.
    const unreachable = !poolFailure && isDatabaseUnreachable(error);
    // A socket failure that is not the database's is another service's: a
    // `fetch()`, an S3 call. It answered `500` with the errno as the code
    // (`ECONNREFUSED`), or `INTERNAL_ERROR` — a server fault, for a service it
    // calls being down.
    const upstream = !poolFailure && !unreachable && !dbError && hasUpstreamSocketFailure(error);

    const connectionLimit = connectionLimitOf(dbError);
    if (connectionLimit) noteDbConnectionError(connectionLimit);
    else if (poolFailure) noteDbConnectionError(poolFailure === "DB_POOL_EXHAUSTED" ? "pool_exhausted" : "connect_timeout");
    else if (unreachable) noteDbConnectionError("unreachable");

    if (connectionLimit) {
        code = "DB_CONNECTIONS_EXHAUSTED";
        statusCode = 503;
        logMessage = `The database server is out of connections (SQLSTATE ${connectionLimit}): ${dbError?.message ?? ""}`.trim();
        warnConnectionLimit(connectionLimit);
        c.header("Retry-After", String(CONNECTION_LIMIT_RETRY_AFTER_SECONDS));
    } else if (poolFailure) {
        code = poolFailure;
        statusCode = 503;
        logMessage = poolFailure === "DB_POOL_EXHAUSTED"
            ? "Timed out waiting for a database connection: every pooled connection was busy (DB_POOL_MAX)."
            : "Timed out opening a database connection (DB_POOL_CONNECT_TIMEOUT).";
        warnPoolFailure(poolFailure);
        c.header("Retry-After", String(POOL_RETRY_AFTER_SECONDS));
    } else if (unreachable) {
        code = "DATABASE_UNAVAILABLE";
        statusCode = 503;
        const closedDatabase = closedDatabaseName(error);
        const reason = describeConnectionFailure(error);
        logMessage = closedDatabase !== null
            ? `Database "${closedDatabase}" is closed to new connections.`
            : `The database could not be reached: ${reason}.`;
        if (!warnIfDatabaseClosed(error)) warnDatabaseUnreachable(reason);
        c.header("Retry-After", String(DATABASE_RETRY_AFTER_SECONDS));
    } else if (upstream) {
        code = "SERVICE_UNAVAILABLE";
        statusCode = 503;
        logMessage = `A service this request depends on could not be reached: ${describeConnectionFailure(error)}.`;
    } else if (resolvedCause && (resolvedCause.code === "ENETUNREACH" || resolvedCause.code === "ECONNREFUSED")) {
        // Some other service: a database that cannot be reached is the arm
        // above, so this one does not say "database".
        const cause = resolvedCause;
        logMessage = cause.code === "ENETUNREACH"
            ? `Network unreachable: cannot connect to ${cause.address}:${cause.port}.`
            : `Connection refused by ${cause.address}:${cause.port}.`;
    } else if ("code" in error && error.code === "ENETUNREACH") {
         const netErr = error as PgLikeError;
         logMessage = `Network unreachable. Cannot connect to service at ${netErr.address}:${netErr.port}.`;
    } else if (dbError && (dbError.code === "42703" || dbError.code === "42P01")) {
        code = "SCHEMA_DRIFT";
        const issue = dbError.code === "42703" ? "column" : "table";
        const identifier = dbError.table || dbError.column || extractMissingIdentifier(dbError.message) || "unknown";
        logMessage = `Schema drift: ${issue} "${identifier}" does not exist in the database. ${schemaDriftRemedy().short}`;
    } else if (dbError) {
        const parts = [`[PG ${dbError.code}] ${dbError.message}`];
        if (dbError.detail) parts.push(`Detail: ${dbError.detail}`);
        if (dbError.hint) parts.push(`Hint: ${dbError.hint}`);
        if (dbError.table) parts.push(`Table: ${dbError.table}`);
        if (dbError.column) parts.push(`Column: ${dbError.column}`);
        if (dbError.constraint) parts.push(`Constraint: ${dbError.constraint}`);
        if (dbError.code === "42501") {
            code = "DB_PERMISSION_DENIED";
            const ungranted = missingGrant(dbError.message);
            parts.push(ungranted
                ? `The role this request runs as was never granted ${ungranted.kind} "${ungranted.name}" — ` +
                  "a missing GRANT, not a row-level security policy."
                : "The database rejected the statement for lack of privilege — usually a row-level " +
                  `security policy${dbError.table ? ` on "${dbError.table}"` : ""} denying this role, ` +
                  "or a stale FORCE ROW LEVEL SECURITY flag binding the owner connection."
            );
        }
        // 25006 read_only_sql_transaction. A request-scoped read opens its
        // transaction `READ ONLY`, so the only way to reach this is user code on
        // a read path attempting a write — which means an `afterRead` callback,
        // or something it called. Left in the generic branch it was a 500
        // "Internal Server Error", indistinguishable from the database being
        // down; it is the caller's own code, and it is not a server failure.
        if (dbError.code === "25006") {
            code = "READ_ONLY_TRANSACTION";
            statusCode = 409;
            parts.push(READ_ONLY_TRANSACTION_MESSAGE);
        }
        // SQLSTATE class 22 — data exception. The caller sent a value the
        // column's type cannot hold: `?id=eq.abc` on an integer key,
        // `?status=eq.nope` on an enum, a timestamp that is not one, a number
        // past the type's range. Every *other* bad query parameter already has
        // a precise 400 (`INVALID_LIMIT`, `UNKNOWN_FILTER_FIELD`,
        // `INVALID_LOGICAL_GROUP`); a bad *value* fell off the end of this
        // chain and answered 500 INTERNAL_ERROR — and in production `dbMessage`
        // is stripped, so the caller got a bare 500 naming nothing and had no
        // way to learn their own typo was the cause.
        if (dbError.code?.startsWith("22")) {
            code = "INVALID_FILTER_VALUE";
            statusCode = 400;
        }
        logMessage = parts.join(". ");
    }

    const isDbSchemaMismatch = code === "SCHEMA_DRIFT";

    // `logMessage`, not the sanitized client message: the request line is a
    // server log, and the whole point of this branch is the diagnosis it built.
    handOffToRequestLog(c, code, logMessage);

    if (isDbSchemaMismatch) {
        // Database schema mismatch is logged as a warning instead of a fatal error
        if (!requestWillBeLogged(c)) logger.warn(
            `⚠️ [API] ${c.req.method} ${c.req.path} → ${statusCode} ${code}: ${logMessage}` +
            (reqId ? ` [${reqId}]` : "")
        );
        // In dev mode, show a one-time hint to run `cora doctor`
        if (!_schemaDriftHinted && hostEnv().NODE_ENV !== "production") {
            _schemaDriftHinted = true;
            // Drawn rather than hand-aligned: the remedy inside it now varies
            // with the database, and a box whose rows were padded by hand
            // stayed straight only for the text it was written around.
            const WIDTH = 62;
            const row = (text: string) => `│${text.padEnd(WIDTH).slice(0, WIDTH)}│`;
            logger.warn([
                "",
                `┌${"─".repeat(WIDTH)}┐`,
                // One space short, deliberately: the emoji occupies two columns
                // in a terminal and one in `String.length`.
                `│${"  💡 TIP: Run `cora doctor` for full schema diagnostics".padEnd(WIDTH - 1)}│`,
                row(""),
                ...schemaDriftRemedy().lines.map(row),
                `└${"─".repeat(WIDTH)}┘`,
                ""
            ].join("\n"));
        }
    } else if (connectionLimit || poolFailure || unreachable) {
        // Said once a minute by `warnConnectionLimit` / `warnPoolFailure` / `warnDatabaseUnreachable`;
        // the request line carries each occurrence.
        if (!requestWillBeLogged(c)) logger.warn(
            `⚠️ [API] ${c.req.method} ${c.req.path} → ${statusCode} ${code}: ${logMessage}` +
            (reqId ? ` [${reqId}]` : "")
        );
    } else if (code === "READ_ONLY_TRANSACTION" || code === "INVALID_FILTER_VALUE") {
        // A 4xx: the application's own callback, refused — or a filter value
        // the caller's own request could not have worked with. Not a server
        // fault, so not an ❌ in the log either — and, like the drift arm above,
        // not a second line when the request log is already going to carry it.
        if (!requestWillBeLogged(c)) logger.warn(
            `⚠️ [API] ${c.req.method} ${c.req.path} → ${statusCode} ${code}: ${logMessage}` +
            (reqId ? ` [${reqId}]` : "")
        );
    } else if (!requestWillBeLogged(c)) {
        // Unexpected errors — log at error level
        logger.error(
            `❌ [API] ${c.req.method} ${c.req.path} → ${statusCode} ${code}: ${logMessage}` +
            (reqId ? ` [${reqId}]` : "")
        );
    }

    // Suppress the huge stack trace for known DB errors: it is noisy, and the
    // extracted [PG …] line above carries the signal. The SQL and the bound
    // params it used to leak are no longer this branch's problem — `logger`
    // strips Drizzle's `Failed query: … / params: …` wrapper out of every
    // message and stack it emits, so the fallbacks below (a connection dropped
    // mid-statement carries no SQLSTATE, so `dbError` is null and the stack is
    // logged) are covered too.
    const suppressStack = isDbSchemaMismatch || dbError !== null || poolFailure !== undefined || unreachable ||
        (statusCode < 500 && code === "BAD_REQUEST");
    if (!suppressStack) {
        // The error goes in as a value, not as `String(error.stack)`. A string
        // is a leaf to the logger: `serialiseError` — the `.cause`/
        // `AggregateError` walker the boot path relies on — never runs on one,
        // so the request path used to print the outer wrapper's stack and drop
        // the sentence that says what actually failed (`connect ECONNRESET`,
        // sitting two `.cause` links down). Structured, it walks the chain and
        // redacts each link on the way.
        logger.error("unhandled request error", { error });
    }

    // Sanitize the message for the client to prevent leaking sensitive details
    // like SQL queries or internal IP addresses.
    let clientMessage = "An unexpected error occurred";
    if (code === "READ_ONLY_TRANSACTION") {
        // Ahead of the generic 4xx arm below, which would echo the raw driver
        // message ("Failed query: insert into …") back to the caller.
        clientMessage = READ_ONLY_TRANSACTION_MESSAGE;
    } else if (code === "INVALID_FILTER_VALUE") {
        // Also ahead of the 4xx arm: `error.message` here is the driver's
        // "Failed query: select … / params: …", which is both unhelpful and the
        // one thing this envelope must never carry.
        clientMessage = describeDataException(dbError || (error as PgLikeError));
    } else if (statusCode < 500 && error.message) {
        // If it's a 4xx error (e.g. from validation), it's generally safe to send the message
        clientMessage = error.message;
    } else if (error instanceof ApiError || error.name === "ApiError") {
        // We already handled ApiError above, but just in case
        clientMessage = error.message;
    } else if (code === "SCHEMA_DRIFT") {
        const pgErr = dbError || (error as PgLikeError);
        const issue = pgErr.code === "42703" ? "column" : "table";
        const identifier = pgErr.table || pgErr.column || extractMissingIdentifier(pgErr.message || error.message) || "unknown";
        clientMessage = `Schema drift: ${issue} "${identifier}" does not exist. ${schemaDriftRemedy().short}`;
    } else if (connectionLimit) {
        clientMessage = "The database is busy: it has no connection free right now. Retry shortly.";
    } else if (poolFailure) {
        clientMessage = "The database is busy: no connection was free in time. Retry shortly.";
    } else if (unreachable) {
        clientMessage = DATABASE_UNAVAILABLE_MESSAGE;
    } else if (upstream) {
        clientMessage = UPSTREAM_UNAVAILABLE_MESSAGE;
    } else if (code === "DB_PERMISSION_DENIED") {
        const ungranted = missingGrant(dbError?.message);
        clientMessage = ungranted
            ? `Permission denied by the database: the role this request runs as has no privilege on ${ungranted.kind} ` +
              `"${ungranted.name}". That is a missing GRANT to that role, not a row-level security policy.`
            : `Permission denied by the database${dbError?.table ? ` on "${dbError.table}"` : ""} (row-level security). Check the RLS policies for this table.`;
    } else if (code === "INTERNAL_ERROR") {
        clientMessage = "Internal Server Error";
    }

    // Database diagnostics for the envelope: the SQLSTATE is always safe to
    // return; message/detail/hint can reference schema internals, so only
    // outside production.
    const dbDetails = dbError ? {
        dbCode: dbError.code,
        ...(hostEnv().NODE_ENV !== "production" && {
            dbMessage: dbError.message,
            ...(dbError.detail && { detail: dbError.detail }),
            ...(dbError.hint && { hint: dbError.hint })
        })
    } : undefined;

    const drift = driftFor(statusCode);

    return c.json({
        error: {
            message: clientMessage,
            code,
            ...(error.details !== undefined
                ? { details: error.details }
                : dbDetails !== undefined ? { details: dbDetails } : {}),
            ...(reqId && { requestId: reqId }),
            ...(drift && { cause: drift })
        }
    } satisfies ErrorResponse, statusCode as ContentfulStatusCode);
};

/**
 * The object a `42501` names when no policy was involved.
 *
 * One SQLSTATE covers two different failures. A policy refusing a row says
 * "… violates row-level security policy …"; a role that was never granted an
 * object says "permission denied for schema cora" (or table, function, …).
 * Answering the second with "check the RLS policies" sent people looking at
 * policies that were fine, for a grant that was missing.
 */
function missingGrant(message: string | undefined): { kind: string; name: string } | undefined {
    const match = message?.match(/^permission denied for (schema|table|relation|view|materialized view|sequence|function|procedure|routine|type|column|database|foreign table|large object|tablespace|language) (.+)$/i);
    return match ? { kind: match[1].toLowerCase(), name: match[2].replace(/^"|"$/g, "") } : undefined;
}

/** The status of a Hono `HTTPException` (a numeric `status` and a `getResponse()`), or undefined. */
export function honoHttpExceptionStatus(error: unknown): number | undefined {
    if (!(error instanceof Error) || !("status" in error) || !("getResponse" in error)) return undefined;
    return typeof error.status === "number" && typeof error.getResponse === "function" ? error.status : undefined;
}

/** The API's code for a Hono `HTTPException`'s status; anything else is `HTTP_<status>`. */
const HTTP_EXCEPTION_CODES: Record<number, string> = {
    400: "BAD_REQUEST",
    401: "UNAUTHORIZED",
    403: "FORBIDDEN",
    404: "NOT_FOUND",
    405: "METHOD_NOT_ALLOWED",
    413: "PAYLOAD_TOO_LARGE",
    429: "RATE_LIMITED"
};

/**
 * Map known error codes to HTTP status codes.
 */
function codeToStatus(code?: string): number | undefined {
    if (!code) return undefined;
    const map: Record<string, number> = {
        BAD_REQUEST: 400,
        INVALID_INPUT: 400,
        WEAK_PASSWORD: 400,
        UNAUTHORIZED: 401,
        INVALID_CREDENTIALS: 401,
        INVALID_TOKEN: 401,
        FORBIDDEN: 403,
        NOT_FOUND: 404,
        CONFLICT: 409,
        EMAIL_EXISTS: 409,
        ROLE_EXISTS: 409,
        READ_ONLY_TRANSACTION: 409,
        INVALID_FILTER_VALUE: 400,
        SCHEMA_DRIFT: 500,
        DB_PERMISSION_DENIED: 500,
        INTERNAL_ERROR: 500,
        NOT_CONFIGURED: 503,
        SERVICE_UNAVAILABLE: 503,
        DB_CONNECTIONS_EXHAUSTED: 503
    };
    return map[code];
}

// The pre-Corabase names, kept so code written against them still compiles.
/** @deprecated Renamed to `CorabaseApiError` in 0.39. */
export type { CorabaseApiError as RebaseApiError };
