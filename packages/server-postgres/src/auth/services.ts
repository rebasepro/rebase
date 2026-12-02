import { eq, getTableName, is, sql, type SQL } from "drizzle-orm";
import { getTableConfig, PgTable, type AnyPgColumn } from "drizzle-orm/pg-core";
import { asCorabasePgTable, type CorabasePgTable } from "../types";
import { users, refreshTokens, passwordResetTokens, userIdentities, magicLinkTokens, createAuthSchema } from "../schema/auth-schema";
import {
    UserRepository,
    TokenRepository,
    MfaRepository,
    AuthRepository,
    UserData,
    CreateUserData,
    RefreshTokenInfo,
    RefreshTokenSession,
    PasswordResetTokenInfo,
    MagicLinkTokenInfo,
    UserIdentityData,
    ListUsersOptions,
    PaginatedUsersResult,
    ListGuestsOptions,
    PaginatedGuestsResult,
    MfaFactor,
    MfaChallengeInfo,
    AccountAccessState,
    PendingEmailChange,
    ApiError
} from "@corabase/server";
import { roleNameProblem } from "@corabase/types";
import { toSnakeCase, camelCase } from "@corabase/utils";
import { escapeLikePattern } from "../utils/drizzle-conditions";
import { extractPgError } from "../utils/pg-error-utils";

export interface AuthSchemaTables {
    users: CorabasePgTable;
    refreshTokens: CorabasePgTable;
    passwordResetTokens: CorabasePgTable;
    appConfig: CorabasePgTable;
    userIdentities: CorabasePgTable;
    /**
     * Optional so a caller that builds the five above keeps compiling; when
     * absent, the schema of `refreshTokens` decides where the magic-link
     * tokens are (they live beside it — see `ensureAuthTablesExist`).
     */
    magicLinkTokens?: CorabasePgTable;
}

/**
 * The schema the auth tables live in, read off the tables a service was given:
 * `corabase` by default, the users table's own schema for a `defineAuthTable` with a
 * `schema` of its own (`ensureAuthTablesExist` puts every auth table there).
 */
function authSchemaOf(tableOrTables?: CorabasePgTable | Partial<AuthSchemaTables>): string {
    const tables = authTablesOf(tableOrTables);
    if (!tables?.refreshTokens) return "corabase";
    return getTableConfig(tables.refreshTokens).schema ?? "public";
}

/** The tables object a service was given, or `undefined` when it was handed one table (or nothing). */
function authTablesOf(tableOrTables?: CorabasePgTable | Partial<AuthSchemaTables>): Partial<AuthSchemaTables> | undefined {
    if (!tableOrTables || is(tableOrTables, PgTable)) return undefined;
    return tableOrTables;
}

function getColumnKey(table: CorabasePgTable | undefined, ...keys: string[]): string | undefined {
    if (!table) return undefined;
    for (const key of keys) {
        if (key in table) return key;
        const snake = toSnakeCase(key);
        if (snake in table) return snake;
        const camel = camelCase(key);
        if (camel in table) return camel;
    }
    return undefined;
}

/** `"schema"."table"`, for the statements written as raw SQL. */
function qualifiedTableName(table: CorabasePgTable): string {
    const schema = getTableConfig(table).schema || "public";
    return `"${schema}"."${getTableName(table)}"`;
}

/** The shape of a session id sign-in mints (`randomUUID()`). */
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function getColumn(table: CorabasePgTable | undefined, ...keys: string[]): CorabasePgTable[string] | undefined {
    if (!table) return undefined;
    const key = getColumnKey(table, ...keys);
    return key ? table[key] : undefined;
}

/**
 * The single definition of what an email address looks like in storage.
 *
 * Reads have always folded case; writes did not, and normalising was left to
 * each caller. That asymmetry is only ever one forgotten `.toLowerCase()` away
 * from a row no lookup can find — the account exists, every sign-in path
 * reports no such user, and the byte-exact UNIQUE on the column does not stop a
 * duplicate differing only in case. Applied on both sides here so the guarantee
 * belongs to the repository rather than to its callers' discipline; the
 * `lower(email)` unique index added in `ensureAuthTablesExist` is the database
 * half of the same rule.
 *
 * Whitespace goes too: a trailing space survives the fold and reproduces the
 * problem exactly.
 *
 * Re-exported rather than defined here: `@corabase/server` writes this column
 * too, and a second copy of this rule is the defect it exists to prevent.
 */
import { normalizeEmail } from "@corabase/common";
import type { PgSqlDatabase } from "../interfaces";
export { normalizeEmail };

/**
 * PostgreSQL implementation of UserRepository.
 * Handles all user-related database operations using Drizzle ORM.
 */
export class UserService implements UserRepository {
    private usersTable: CorabasePgTable;
    private userIdentitiesTable: CorabasePgTable;
    /** Read by `getAccountAccessState`, to say whether one sign-in is still live. */
    private refreshTokensTable: CorabasePgTable;

    constructor(
        private db: PgSqlDatabase,
        tableOrTables?: CorabasePgTable | Partial<AuthSchemaTables>
    ) {
        if (tableOrTables && ((tableOrTables as Partial<AuthSchemaTables>).users)) {
            const tables = tableOrTables as Partial<AuthSchemaTables>;
            this.usersTable = (tables.users || users) as CorabasePgTable;
            this.userIdentitiesTable = (tables.userIdentities || userIdentities) as CorabasePgTable;
            this.refreshTokensTable = (tables.refreshTokens || refreshTokens) as CorabasePgTable;
        } else {
            const table = tableOrTables as CorabasePgTable | undefined;
            this.usersTable = table || asCorabasePgTable(users);
            this.userIdentitiesTable = asCorabasePgTable(userIdentities);
            this.refreshTokensTable = asCorabasePgTable(refreshTokens);
        }
    }

    private getQualifiedUsersTableName(): string {
        const name = getTableName(this.usersTable);
        const schema = getTableConfig(this.usersTable).schema || "public";
        return `"${schema}"."${name}"`;
    }

    /**
     * Run a privileged auth write with an explicitly cleared RLS context.
     *
     * The auth services run on the base/owner connection, which by design
     * carries a NULL `app.uid` so the `cora.uid() IS NULL` server-escape
     * in the default policies applies. That NULL is normally guaranteed by
     * `set_config(..., is_local = true)` resetting at transaction end — but a
     * GUC that survives on a pooled connection (or a connection role that
     * doesn't bypass RLS: FORCE ROW LEVEL SECURITY, or a non-owner role)
     * turns the trusted write into an RLS-scoped one and denies it with
     * SQLSTATE 42501. Clearing the GUCs here, transaction-locally at the
     * single chokepoint, makes the server context deterministic instead of
     * trusting whatever state the pool hands us. `cora.uid()` reads '' as
     * NULL via NULLIF, so '' is the server context.
     */
    private async withServerContext<T>(fn: (db: PgSqlDatabase) => Promise<T>): Promise<T> {
        return await this.db.transaction(async (tx) => {
            await tx.execute(sql`
                SELECT set_config('app.uid', '', true),
                       set_config('app.user_id', '', true),
                       set_config('app.user_roles', '', true),
                       set_config('app.jwt', '', true)
            `);
            return await fn(tx);
        });
    }

    private mapRowToUser(row: Record<string, unknown>): UserData {
        if (!row) return row as UserData;

        const id = (row.id ?? row.uid) as string;
        const email = row.email as string;
        const passwordHash = (row.password_hash ?? row.passwordHash ?? null) as string | null | undefined;
        const displayName = (row.display_name ?? row.displayName ?? null) as string | null | undefined;
        const photoUrl = (row.photo_url ?? row.photoUrl ?? row.photoURL ?? null) as string | null | undefined;
        const emailVerified = (row.email_verified ?? row.emailVerified ?? false) as boolean;
        const emailVerificationToken = (row.email_verification_token ?? row.emailVerificationToken ?? null) as string | null | undefined;
        const emailVerificationSentAt = (row.email_verification_sent_at ?? row.emailVerificationSentAt ?? null) as string | number | Date | null;
        const isAnonymous = (row.is_anonymous ?? row.isAnonymous ?? false) as boolean;
        const disabledAt = row.disabled_at ?? row.disabledAt ?? null;
        const createdAt = (row.created_at ?? row.createdAt) as string | number | Date | undefined;
        const updatedAt = (row.updated_at ?? row.updatedAt) as string | number | Date | undefined;

        const metadata: Record<string, any> = { ...((row.metadata as Record<string, any> | undefined) || {}) };

        const knownKeys = new Set([
            "id", "uid", "email",
            "password_hash", "passwordHash",
            "display_name", "displayName",
            "photo_url", "photoUrl", "photoURL",
            "email_verified", "emailVerified",
            "email_verification_token", "emailVerificationToken",
            "email_verification_sent_at", "emailVerificationSentAt",
            "is_anonymous", "isAnonymous",
            "disabled_at", "disabledAt",
            "tokens_valid_after", "tokensValidAfter",
            // Never metadata: the change is the account's business, and the
            // token's hash is a secret.
            "pending_email", "pendingEmail",
            "email_change_token", "emailChangeToken",
            "email_change_sent_at", "emailChangeSentAt",
            "roles",
            "created_at", "createdAt",
            "updated_at", "updatedAt",
            "metadata"
        ]);

        for (const [key, val] of Object.entries(row)) {
            if (!knownKeys.has(key)) {
                const camelKey = camelCase(key);
                metadata[camelKey] = val;
            }
        }

        return {
            id,
            email,
            passwordHash,
            displayName,
            photoUrl,
            emailVerified,
            emailVerificationToken,
            emailVerificationSentAt: emailVerificationSentAt ? new Date(emailVerificationSentAt) : null,
            isAnonymous,
            ...(disabledAt ? { disabled: true } : {}),
            createdAt: createdAt ? new Date(createdAt) : new Date(),
            updatedAt: updatedAt ? new Date(updatedAt) : new Date(),
            metadata
        };
    }

    private mapPayload(data: Partial<CreateUserData>): Record<string, unknown> {
        if (!data) return {};

        const payload: Record<string, unknown> = {};

        const idKey = getColumnKey(this.usersTable, "id") || "id";
        const emailKey = getColumnKey(this.usersTable, "email") || "email";
        const passwordHashKey = getColumnKey(this.usersTable, "passwordHash", "password_hash") || "passwordHash";
        const displayNameKey = getColumnKey(this.usersTable, "displayName", "display_name") || "displayName";
        const photoUrlKey = getColumnKey(this.usersTable, "photoUrl", "photo_url") || "photoUrl";
        const emailVerifiedKey = getColumnKey(this.usersTable, "emailVerified", "email_verified") || "emailVerified";
        const emailVerificationTokenKey = getColumnKey(this.usersTable, "emailVerificationToken", "email_verification_token") || "emailVerificationToken";
        const emailVerificationSentAtKey = getColumnKey(this.usersTable, "emailVerificationSentAt", "email_verification_sent_at") || "emailVerificationSentAt";
        const isAnonymousKey = getColumnKey(this.usersTable, "isAnonymous", "is_anonymous") || "isAnonymous";
        const createdAtKey = getColumnKey(this.usersTable, "createdAt", "created_at") || "createdAt";
        const updatedAtKey = getColumnKey(this.usersTable, "updatedAt", "updated_at") || "updatedAt";
        const metadataKey = getColumnKey(this.usersTable, "metadata") || "metadata";

        if ("id" in data) payload[idKey] = data.id;
        if ("email" in data) payload[emailKey] = normalizeEmail(data.email);
        if ("passwordHash" in data) payload[passwordHashKey] = data.passwordHash;
        if ("displayName" in data) payload[displayNameKey] = data.displayName;
        if ("photoUrl" in data) payload[photoUrlKey] = data.photoUrl;
        if ("emailVerified" in data) payload[emailVerifiedKey] = data.emailVerified;
        if ("emailVerificationToken" in data) payload[emailVerificationTokenKey] = data.emailVerificationToken;
        if ("emailVerificationSentAt" in data) payload[emailVerificationSentAtKey] = data.emailVerificationSentAt;
        if ("isAnonymous" in data) payload[isAnonymousKey] = data.isAnonymous;
        if ("createdAt" in data) payload[createdAtKey] = data.createdAt;
        if ("updatedAt" in data) payload[updatedAtKey] = data.updatedAt;

        const metadata: Record<string, any> = { ...(data.metadata || {}) };
        const remainingMetadata: Record<string, any> = {};

        for (const [key, val] of Object.entries(metadata)) {
            const tableColKey = getColumnKey(this.usersTable, key);
            if (tableColKey &&
                tableColKey !== idKey &&
                tableColKey !== emailKey &&
                tableColKey !== passwordHashKey &&
                tableColKey !== displayNameKey &&
                tableColKey !== photoUrlKey &&
                tableColKey !== emailVerifiedKey &&
                tableColKey !== emailVerificationTokenKey &&
                tableColKey !== emailVerificationSentAtKey &&
                tableColKey !== isAnonymousKey &&
                tableColKey !== createdAtKey &&
                tableColKey !== updatedAtKey &&
                tableColKey !== metadataKey) {
                payload[tableColKey] = val;
            } else {
                remainingMetadata[key] = val;
            }
        }

        if (metadataKey in this.usersTable) {
            payload[metadataKey] = remainingMetadata;
        }

        return payload;
    }

    /**
     * @see UserRepository.createUser — an email already in use is a 409.
     *
     * The route checks first and answers 409; this is the same answer for the
     * requests that get past the check, which two clicks on a signup button
     * are enough to produce. `PersistService` has mapped `23505` to a conflict
     * for collection writes since the layer that holds the SQLSTATE was made
     * responsible for saying whose fault a failure is; the auth writes never
     * got the same treatment and reached the client as "Internal Server Error".
     */
    async createUser(data: CreateUserData): Promise<UserData> {
        const payload = this.mapPayload(data);
        try {
            const [row] = await this.withServerContext(async (db) =>
                (await db.insert(this.usersTable).values(payload).returning()) as Record<string, unknown>[]
            );
            return this.mapRowToUser(row);
        } catch (error) {
            // Drizzle wraps the pg error, so the SQLSTATE is down the `cause`
            // chain rather than on the error itself.
            const pgError = extractPgError(error);
            if (pgError?.code === "23505") {
                // A kept id (an import) can collide on the key as well as on
                // the email; the key's constraint is the one ending `_pkey`.
                if (data.id !== undefined && pgError.constraint?.endsWith("_pkey")) {
                    throw ApiError.conflict("An account with this id already exists", "ID_EXISTS");
                }
                throw ApiError.conflict("Email already registered", "EMAIL_EXISTS");
            }
            // A kept id the id column cannot hold: not a uuid on a uuid column,
            // not a number on an integer one (22P02), or a column that
            // generates every id itself (428C9, GENERATED ALWAYS).
            if (data.id !== undefined && (pgError?.code === "22P02" || pgError?.code === "428C9")) {
                throw ApiError.badRequest(
                    pgError.code === "428C9"
                        ? "The users table generates its ids, so an account cannot keep one: leave `id` out."
                        : `The users table's id column cannot hold this id: ${pgError.message}`,
                    "INVALID_ID"
                );
            }
            throw error;
        }
    }

    async getUserById(id: string): Promise<UserData | null> {
        const idCol = getColumn(this.usersTable, "id");
        if (!idCol) return null;
        let row: unknown;
        try {
            [row] = await this.db.select().from(this.usersTable).where(eq(idCol, id));
        } catch (error) {
            // An id the column cannot hold (`abc` against a uuid key) names no
            // account; Postgres refuses to compare it (22P02) rather than
            // finding nothing.
            if (extractPgError(error)?.code === "22P02") return null;
            throw error;
        }
        return row ? this.mapRowToUser(row as Record<string, unknown>) : null;
    }

    async getUserByEmail(email: string): Promise<UserData | null> {
        const emailCol = getColumn(this.usersTable, "email");
        if (!emailCol) return null;
        const [row] = await this.db.select().from(this.usersTable).where(eq(emailCol, normalizeEmail(email)));
        return row ? this.mapRowToUser(row as Record<string, unknown>) : null;
    }

    async getUserByIdentity(provider: string, providerId: string): Promise<UserData | null> {
        const userIdCol = getColumn(this.usersTable, "id");
        if (!userIdCol) return null;

        const result = await this.db
            .select({ user: this.usersTable })
            .from(this.usersTable)
            .innerJoin(this.userIdentitiesTable, eq(userIdCol, this.userIdentitiesTable.uid))
            .where(
                sql`${this.userIdentitiesTable.provider} = ${provider} AND ${this.userIdentitiesTable.providerId} = ${providerId}`
            )
            .limit(1);

        if (result.length === 0) return null;
        return this.mapRowToUser(result[0].user as Record<string, unknown>);
    }

    async getUserIdentities(uid: string): Promise<UserIdentityData[]> {
        const schema = getTableConfig(this.userIdentitiesTable).schema || "public";
        const result = await this.db.execute(sql`
            SELECT id, uid, provider, provider_id, profile_data, created_at, updated_at
            FROM ${sql.raw(`"${schema}"."user_identities"`)}
            WHERE uid = ${uid}
        `);

        return result.rows.map((row: Record<string, unknown>) => ({
            id: row.id as string,
            uid: row.uid as string,
            provider: row.provider as string,
            providerId: row.provider_id as string,
            profileData: (row.profile_data as Record<string, unknown> | null) ?? null,
            createdAt: row.created_at as Date,
            updatedAt: row.updated_at as Date
        }));
    }

    /**
     * @see UserRepository.unlinkUserIdentity — scoped to the user as well as
     * the identity, so it can only ever detach an identity from the account
     * it names.
     */
    async unlinkUserIdentity(uid: string, provider: string, providerId: string): Promise<void> {
        await this.withServerContext(async (db) => db.delete(this.userIdentitiesTable).where(
            sql`${this.userIdentitiesTable.uid} = ${uid} AND ${this.userIdentitiesTable.provider} = ${provider} AND ${this.userIdentitiesTable.providerId} = ${providerId}`
        ));
    }

    async linkUserIdentity(uid: string, provider: string, providerId: string, profileData?: Record<string, unknown>): Promise<void> {
        await this.withServerContext(async (db) => db.insert(this.userIdentitiesTable).values({
            uid,
            provider,
            providerId,
            profileData: profileData || null
        }).onConflictDoNothing({ target: [this.userIdentitiesTable.provider, this.userIdentitiesTable.providerId] }));
    }

    async updateUser(id: string, data: Partial<Omit<CreateUserData, "id">>): Promise<UserData | null> {
        const idCol = getColumn(this.usersTable, "id");
        if (!idCol) return null;
        const payload = this.mapPayload(data);
        const updatedAtKey = getColumnKey(this.usersTable, "updatedAt", "updated_at") || "updatedAt";
        payload[updatedAtKey] = new Date();

        let row: Record<string, unknown> | undefined;
        try {
            [row] = await this.withServerContext(async (db) =>
                (await db
                    .update(this.usersTable)
                    .set(payload)
                    .where(eq(idCol, id))
                    .returning()) as Record<string, unknown>[]
            );
        } catch (error) {
            // The unique index `createUser` maps, reached by an email change
            // onto an address another account holds — the same 409.
            if (extractPgError(error)?.code === "23505") {
                throw ApiError.conflict("Email already registered", "EMAIL_EXISTS");
            }
            throw error;
        }
        return row ? this.mapRowToUser(row) : null;
    }

    async deleteUser(id: string): Promise<void> {
        const idCol = getColumn(this.usersTable, "id");
        if (!idCol) return;
        await this.withServerContext(async (db) => db.delete(this.usersTable).where(eq(idCol, id)));
    }

    async listUsers(): Promise<UserData[]> {
        const rows = await this.db.select().from(this.usersTable);
        return (rows as Record<string, unknown>[]).map(row => this.mapRowToUser(row));
    }

    /**
     * @see UserRepository.firstUserIds — an unordered `LIMIT` read of the
     * primary key, not `listUsersPaginated`'s count and sort of every row.
     */
    async firstUserIds(limit: number): Promise<string[]> {
        const idCol = getColumn(this.usersTable, "id");
        const idColumn = idCol ? idCol.name : "id";
        const result = await this.db.execute(sql`
            SELECT ${sql.identifier(idColumn)} AS id FROM ${sql.raw(this.getQualifiedUsersTableName())} LIMIT ${limit}
        `);
        // Read as `mapRowToUser` reads it, so an id compares equal to the
        // `UserData.id` the same repository returned for that row.
        return (result.rows as Array<{ id: string }>).map(row => row.id);
    }

    async listUsersPaginated(options?: ListUsersOptions): Promise<PaginatedUsersResult> {
        const limit = options?.limit ?? 25;
        const offset = options?.offset ?? 0;
        const search = options?.search?.trim() || "";
        const orderBy = options?.orderBy || "createdAt";
        const orderDir = options?.orderDir || "desc";
        const roleId = options?.roleId;

        const orderCol = getColumn(this.usersTable, orderBy);
        const orderColumn = orderCol ? orderCol.name : "created_at";
        const direction = orderDir === "asc" ? sql`ASC` : sql`DESC`;

        const emailCol = getColumn(this.usersTable, "email");
        const emailColumn = emailCol ? emailCol.name : "email";
        const displayNameCol = getColumn(this.usersTable, "displayName", "display_name");
        const displayNameColumn = displayNameCol ? displayNameCol.name : "display_name";
        const idCol = getColumn(this.usersTable, "id");
        const idColumn = idCol ? idCol.name : "id";

        const usersTableName = this.getQualifiedUsersTableName();
        const conditions = [];
        if (roleId) {
            conditions.push(sql`${roleId} = ANY(${sql.raw(usersTableName)}.roles)`);
        }
        if (search) {
            // `search` is a substring search over the admin user list, not a
            // pattern the caller writes: the same reasoning as the collection
            // search path, so it shares that path's helper rather than growing
            // a second copy that can drift. See `escapeLikePattern`.
            //
            // Email, name, any role the user holds, and the uid: what an
            // administrator has in hand when looking someone up — Studio's
            // "Run as" picker says it searches by name, email or role, and a
            // uid is what the users table and the logs show.
            const pattern = `%${escapeLikePattern(search)}%`;
            const table = sql.raw(usersTableName);
            conditions.push(sql`(${table}.${sql.raw(emailColumn)} ILIKE ${pattern}
                OR ${table}.${sql.raw(displayNameColumn)} ILIKE ${pattern}
                OR EXISTS (SELECT 1 FROM unnest(${table}.roles) AS user_role(name) WHERE user_role.name ILIKE ${pattern})
                OR CAST(${table}.${sql.raw(idColumn)} AS text) ILIKE ${pattern})`);
        }

        const whereClause = conditions.length > 0 ? sql`WHERE ${sql.join(conditions, sql` AND `)}` : sql``;

        // Sorting: users with roles first if no role filter, then by requested
        // order, then by id. The id is what makes the order total: the pages
        // are cut by OFFSET, and over a tie — every user a seed or an import
        // created in one statement shares `created_at` — Postgres is free to
        // order the tied rows differently for each page, so one user is served
        // on two pages and another on none.
        const tieBreak = sql`${sql.raw(usersTableName)}.${sql.raw(idColumn)} ASC`;
        const orderByClause = roleId
            ? sql`ORDER BY ${sql.raw(usersTableName)}.${sql.raw(orderColumn)} ${direction}, ${tieBreak}`
            : sql`ORDER BY array_length(${sql.raw(usersTableName)}.roles, 1) DESC NULLS LAST, ${sql.raw(usersTableName)}.${sql.raw(orderColumn)} ${direction}, ${tieBreak}`;

        const countResult = await this.db.execute(sql`
            SELECT count(*)::int as total FROM ${sql.raw(usersTableName)}
            ${whereClause}
        `);
        const total = (countResult.rows[0] as { total: number }).total;

        const dataResult = await this.db.execute(sql`
            SELECT * FROM ${sql.raw(usersTableName)}
            ${whereClause}
            ${orderByClause}
            LIMIT ${limit} OFFSET ${offset}
        `);
        const rows = dataResult.rows;

        // Map rows to camelCase UserData
        const mappedUsers: UserData[] = (rows as Record<string, unknown>[]).map((row) => this.mapRowToUser(row));

        return { users: mappedUsers,
            total,
            limit,
            offset };
    }

    /**
     * @see UserRepository.listGuests — what a guest is, as SQL. The list and the
     * delete both read this, so nothing can be listed for deletion that the
     * delete would not call a guest. A column name falls back to its physical
     * name and never to no condition: a table without the column fails the
     * statement rather than widening it.
     */
    private isGuest(): SQL {
        const users = sql.raw(this.getQualifiedUsersTableName());
        const column = (key: string, physical: string) => sql.identifier(getColumn(this.usersTable, key, physical)?.name ?? physical);
        const identities = sql.raw(qualifiedTableName(this.userIdentitiesTable));
        return sql`${users}.${column("isAnonymous", "is_anonymous")} = TRUE
            AND ${users}.${column("passwordHash", "password_hash")} IS NULL
            AND NOT EXISTS (SELECT 1 FROM ${identities} ui WHERE ui.uid = ${users}.${column("id", "id")})`;
    }

    /** @see UserRepository.listGuests */
    async listGuests(options?: ListGuestsOptions): Promise<PaginatedGuestsResult> {
        const limit = options?.limit ?? 25;
        const offset = options?.offset ?? 0;
        const users = sql.raw(this.getQualifiedUsersTableName());
        const idColumn = sql.identifier(getColumn(this.usersTable, "id")?.name ?? "id");
        const createdAt = sql`${users}.${sql.identifier(getColumn(this.usersTable, "createdAt", "created_at")?.name ?? "created_at")}`;
        const tokens = sql.raw(qualifiedTableName(this.refreshTokensTable));
        // GREATEST skips the NULL of a guest with no token left.
        const lastSeenAt = sql`GREATEST(${createdAt}, (SELECT MAX(rt.created_at) FROM ${tokens} rt WHERE rt.uid = ${users}.${idColumn}))`;

        const where = options?.lastSeenBefore
            ? sql`${this.isGuest()} AND ${lastSeenAt} < ${options.lastSeenBefore.toISOString()}::timestamptz`
            : this.isGuest();

        const counted = await this.db.execute(sql`SELECT count(*)::int AS total FROM ${users} WHERE ${where}`);
        const listed = await this.db.execute(sql`
            SELECT ${users}.${idColumn} AS id, ${createdAt} AS created_at, ${lastSeenAt} AS last_seen_at
            FROM ${users}
            WHERE ${where}
            ORDER BY last_seen_at ASC, id ASC
            LIMIT ${limit} OFFSET ${offset}
        `);
        return {
            guests: (listed.rows as Array<{ id: string; created_at: string | Date; last_seen_at: string | Date }>).map(row => ({
                id: row.id,
                createdAt: new Date(row.created_at),
                lastSeenAt: new Date(row.last_seen_at)
            })),
            total: (counted.rows[0] as { total: number }).total
        };
    }

    /** @see UserRepository.deleteGuest */
    async deleteGuest(id: string): Promise<boolean> {
        const users = sql.raw(this.getQualifiedUsersTableName());
        const idColumn = sql.identifier(getColumn(this.usersTable, "id")?.name ?? "id");
        try {
            const deleted = await this.withServerContext(db => db.execute(sql`
                DELETE FROM ${users} WHERE ${users}.${idColumn} = ${id} AND ${this.isGuest()} RETURNING 1
            `));
            return deleted.rows.length > 0;
        } catch (error) {
            // 23503 for NO ACTION, and for RESTRICT before Postgres 18; 23001 for RESTRICT from it on.
            const code = extractPgError(error)?.code;
            if (code === "23503" || code === "23001") {
                throw ApiError.conflict("A row of this project's own requires this guest, so it was not deleted.", "GUEST_REFERENCED");
            }
            throw error;
        }
    }

    /**
     * Update user's password hash; `null` removes the password.
     */
    async updatePassword(id: string, passwordHash: string | null): Promise<void> {
        const idCol = getColumn(this.usersTable, "id");
        if (!idCol) return;
        const passwordHashColKey = getColumnKey(this.usersTable, "passwordHash", "password_hash") || "passwordHash";
        const updatedAtColKey = getColumnKey(this.usersTable, "updatedAt", "updated_at") || "updatedAt";

        await this.withServerContext(async (db) => db
            .update(this.usersTable)
            .set({
                [passwordHashColKey]: passwordHash,
                [updatedAtColKey]: new Date()
            })
            .where(eq(idCol, id)));
    }

    /**
     * Set email verification status
     */
    async setEmailVerified(id: string, verified: boolean): Promise<void> {
        const idCol = getColumn(this.usersTable, "id");
        if (!idCol) return;
        const emailVerifiedColKey = getColumnKey(this.usersTable, "emailVerified", "email_verified") || "emailVerified";
        const emailVerificationTokenColKey = getColumnKey(this.usersTable, "emailVerificationToken", "email_verification_token") || "emailVerificationToken";
        const updatedAtColKey = getColumnKey(this.usersTable, "updatedAt", "updated_at") || "updatedAt";

        await this.withServerContext(async (db) => db
            .update(this.usersTable)
            .set({
                [emailVerifiedColKey]: verified,
                [emailVerificationTokenColKey]: null,
                [updatedAtColKey]: new Date()
            })
            .where(eq(idCol, id)));
    }

    /**
     * Set email verification token
     */
    async setVerificationToken(id: string, token: string | null): Promise<void> {
        const idCol = getColumn(this.usersTable, "id");
        if (!idCol) return;
        const emailVerificationTokenColKey = getColumnKey(this.usersTable, "emailVerificationToken", "email_verification_token") || "emailVerificationToken";
        const emailVerificationSentAtColKey = getColumnKey(this.usersTable, "emailVerificationSentAt", "email_verification_sent_at") || "emailVerificationSentAt";
        const updatedAtColKey = getColumnKey(this.usersTable, "updatedAt", "updated_at") || "updatedAt";

        await this.withServerContext(async (db) => db
            .update(this.usersTable)
            .set({
                [emailVerificationTokenColKey]: token,
                [emailVerificationSentAtColKey]: token ? new Date() : null,
                [updatedAtColKey]: new Date()
            })
            .where(eq(idCol, id)));
    }

    /**
     * Find user by email verification token
     */
    async getUserByVerificationToken(token: string): Promise<UserData | null> {
        const tokenCol = getColumn(this.usersTable, "emailVerificationToken", "email_verification_token");
        if (!tokenCol) return null;
        const [row] = await this.db
            .select()
            .from(this.usersTable)
            .where(eq(tokenCol, token));
        return row ? this.mapRowToUser(row as Record<string, unknown>) : null;
    }

    /**
     * Get role IDs for a user
     */
    async getUserRoleIds(uid: string): Promise<string[]> {
        const usersTableName = this.getQualifiedUsersTableName();
        const result = await this.db.execute(sql`
            SELECT roles FROM ${sql.raw(usersTableName)} WHERE id = ${uid}
        `);

        if (result.rows.length === 0) return [];

        const row = result.rows[0] as { roles: string[] | null };
        return row.roles ?? [];
    }

    /**
     * Set roles for a user (replaces existing roles).
     *
     * Each role is its own bound parameter. The array used to be spelled as a
     * literal, `{${roles.join(",")}}`, so the database parsed what the caller
     * had only checked as strings: `"support,admin"` was stored as two roles,
     * one of them `admin`, and `"NULL"` as a SQL NULL. A name that would be read
     * back as other roles is refused (`roleNameProblem`) — RLS splits the
     * comma-joined `app.user_roles` the same way.
     */
    async setUserRoles(uid: string, roleIds: string[]): Promise<void> {
        const problems = roleIds.flatMap(role => {
            const problem = roleNameProblem(role);
            return problem ? [`${JSON.stringify(role)} ${problem}`] : [];
        });
        if (problems.length > 0) {
            throw ApiError.badRequest(`Not valid role names: ${problems.join("; ")}`, "INVALID_ROLE");
        }
        const usersTableName = this.getQualifiedUsersTableName();
        const rolesArray = roleIds.length === 0
            ? sql`'{}'::text[]`
            : sql`ARRAY[${sql.join(roleIds.map(role => sql`${role}`), sql`, `)}]::text[]`;
        await this.withServerContext(async (db) => db.execute(sql`
            UPDATE ${sql.raw(usersTableName)}
            SET roles = ${rolesArray}, updated_at = NOW()
            WHERE id = ${uid}
        `));
    }

    /**
     * @see UserRepository.mergeUserMetadata — one statement, so a concurrent
     * write to another key is not lost: the given keys are removed, and the
     * non-null ones set again, inside the column's own value.
     */
    async mergeUserMetadata(uid: string, patch: Record<string, unknown>): Promise<void> {
        const metadataColumn = getColumn(this.usersTable, "metadata");
        if (!metadataColumn) {
            throw new Error(`${this.getQualifiedUsersTableName()} has no metadata column to record ${Object.keys(patch).join(", ")} in.`);
        }
        const keys = Object.keys(patch);
        if (keys.length === 0) return;
        const set = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== null && value !== undefined));
        const column = sql.identifier(metadataColumn.name);
        await this.withServerContext(async (db) => db.execute(sql`
            UPDATE ${sql.raw(this.getQualifiedUsersTableName())}
            SET ${column} = (COALESCE(${column}, '{}'::jsonb) - ARRAY[${sql.join(keys.map(key => sql`${key}`), sql`, `)}]::text[]) || ${JSON.stringify(set)}::jsonb,
                updated_at = NOW()
            WHERE id = ${uid}
        `));
    }

    /**
     * Assign a specific role to new user (appends if not present)
     */
    async assignDefaultRole(uid: string, roleId: string): Promise<void> {
        const usersTableName = this.getQualifiedUsersTableName();
        await this.withServerContext(async (db) => db.execute(sql`
            UPDATE ${sql.raw(usersTableName)}
            SET roles = array_append(roles, ${roleId}), updated_at = NOW()
            WHERE id = ${uid} AND NOT (${roleId} = ANY(roles))
        `));
    }

    /**
     * One read of what an access token is judged against: whether the account
     * exists, its roles, and its revocation watermark. See
     * `TokenRepository.getAccountAccessState`.
     *
     * The watermark is read only where the table declares it, as
     * `RefreshTokenService.getTokensValidAfter` reads it — a table without the
     * column has no watermark rather than an error on every request.
     */
    async getAccountAccessState(uid: string, sessionId?: string): Promise<AccountAccessState | null> {
        const usersTableName = this.getQualifiedUsersTableName();
        const watermark = getColumnKey(this.usersTable, "tokensValidAfter", "tokens_valid_after")
            ? sql`u.tokens_valid_after`
            : sql`NULL::timestamptz`;
        // A session is live while one of its refresh tokens is not revoked:
        // logout and `DELETE /auth/sessions/:id` revoke every row of it, and
        // signing out everywhere deletes them. Asked only for an id shaped like
        // the ones sign-in mints, so a `uuid` column is never handed text it
        // cannot cast, and only where the table groups tokens by session.
        const tokens = this.refreshTokensTable;
        const canAskSession = Boolean(sessionId)
            && UUID_SHAPE.test(sessionId ?? "")
            && Boolean(getColumnKey(tokens, "sessionId", "session_id"));
        const revokedClause = getColumnKey(tokens, "revoked")
            ? sql`AND rt.revoked IS NOT TRUE`
            : sql``;
        const sessionActive = canAskSession
            ? sql`EXISTS (
                SELECT 1 FROM ${sql.raw(qualifiedTableName(tokens))} rt
                WHERE rt.uid = u.id AND rt.session_id = ${sessionId} ${revokedClause}
            )`
            : sql`NULL::boolean`;
        const disabled = await this.hasDisabledColumn()
            ? sql`u.disabled_at IS NOT NULL`
            : sql`FALSE`;
        const result = await this.db.execute(sql`
            SELECT u.roles, ${watermark} AS tokens_valid_after, ${sessionActive} AS session_active, ${disabled} AS disabled
            FROM ${sql.raw(usersTableName)} u WHERE u.id = ${uid}
        `);
        if (result.rows.length === 0) return null;
        const row = result.rows[0] as { roles: string[] | null; tokens_valid_after: Date | string | null; session_active: boolean | null; disabled: boolean };
        return {
            roles: row.roles ?? [],
            tokensValidAfter: row.tokens_valid_after ? new Date(row.tokens_valid_after) : null,
            ...(row.session_active === null ? {} : { sessionActive: row.session_active }),
            ...(row.disabled ? { disabled: true } : {})
        };
    }

    /**
     * Whether the users table has `disabled_at`. `ensureAuthTablesExist` adds
     * it to every auth table at boot, but the app's own drizzle object may
     * predate it, so the database is asked — once — rather than the object.
     */
    private disabledColumn?: Promise<boolean>;
    private hasDisabledColumn(): Promise<boolean> {
        this.disabledColumn ??= (async () => {
            const name = getTableName(this.usersTable);
            const schema = getTableConfig(this.usersTable).schema || "public";
            const result = await this.db.execute(sql`
                SELECT 1 FROM information_schema.columns
                WHERE table_schema = ${schema} AND table_name = ${name} AND column_name = 'disabled_at'
            `);
            return result.rows.length > 0;
        })().catch(() => {
            this.disabledColumn = undefined;
            return false;
        });
        return this.disabledColumn;
    }

    /**
     * Whether the users table has the address-change columns. Added at boot to
     * every auth table, but the app's drizzle object never declares them, so
     * the database is asked — once — as for `disabled_at`.
     */
    private emailChangeColumns?: Promise<boolean>;
    private hasEmailChangeColumns(): Promise<boolean> {
        this.emailChangeColumns ??= (async () => {
            const name = getTableName(this.usersTable);
            const schema = getTableConfig(this.usersTable).schema || "public";
            const result = await this.db.execute(sql`
                SELECT count(*)::int AS present FROM information_schema.columns
                WHERE table_schema = ${schema} AND table_name = ${name}
                  AND column_name IN ('pending_email', 'email_change_token', 'email_change_sent_at')
            `);
            return (result.rows[0] as { present: number }).present === 3;
        })().catch(() => {
            this.emailChangeColumns = undefined;
            return false;
        });
        return this.emailChangeColumns;
    }

    private async requireEmailChangeColumns(): Promise<void> {
        if (!(await this.hasEmailChangeColumns())) {
            throw new ApiError(501, "NOT_SUPPORTED", "The users table has no pending_email column; restart the server so it is added.");
        }
    }

    /** @see UserRepository.setPendingEmailChange */
    async setPendingEmailChange(uid: string, change: { email: string; tokenHash: string } | null): Promise<void> {
        await this.requireEmailChangeColumns();
        const usersTableName = this.getQualifiedUsersTableName();
        await this.withServerContext(async (db) => db.execute(change
            ? sql`
                UPDATE ${sql.raw(usersTableName)}
                SET pending_email = ${normalizeEmail(change.email)}, email_change_token = ${change.tokenHash},
                    email_change_sent_at = NOW(), updated_at = NOW()
                WHERE id = ${uid}`
            : sql`
                UPDATE ${sql.raw(usersTableName)}
                SET pending_email = NULL, email_change_token = NULL, email_change_sent_at = NULL, updated_at = NOW()
                WHERE id = ${uid}`));
    }

    /** @see UserRepository.getPendingEmailChange */
    async getPendingEmailChange(uid: string): Promise<PendingEmailChange | null> {
        if (!(await this.hasEmailChangeColumns())) return null;
        const usersTableName = this.getQualifiedUsersTableName();
        const result = await this.db.execute(sql`
            SELECT pending_email, email_change_sent_at FROM ${sql.raw(usersTableName)}
            WHERE id = ${uid} AND pending_email IS NOT NULL AND email_change_sent_at IS NOT NULL
        `);
        const row = result.rows[0] as { pending_email: string; email_change_sent_at: Date | string } | undefined;
        return row ? { email: row.pending_email, sentAt: new Date(row.email_change_sent_at) } : null;
    }

    /** @see UserRepository.findPendingEmailChange */
    async findPendingEmailChange(tokenHash: string): Promise<{ user: UserData; change: PendingEmailChange } | null> {
        if (!(await this.hasEmailChangeColumns())) return null;
        const usersTableName = this.getQualifiedUsersTableName();
        const result = await this.db.execute(sql`
            SELECT * FROM ${sql.raw(usersTableName)}
            WHERE email_change_token = ${tokenHash} AND pending_email IS NOT NULL AND email_change_sent_at IS NOT NULL
        `);
        const row = result.rows[0] as Record<string, unknown> | undefined;
        if (!row) return null;
        return {
            user: this.mapRowToUser(row),
            change: { email: row.pending_email as string, sentAt: new Date(row.email_change_sent_at as Date | string) }
        };
    }

    /** @see UserRepository.applyPendingEmailChange — one write, held to the token. */
    async applyPendingEmailChange(uid: string, tokenHash: string): Promise<UserData | null> {
        await this.requireEmailChangeColumns();
        const usersTableName = this.getQualifiedUsersTableName();
        try {
            const result = await this.withServerContext(async (db) => db.execute(sql`
                UPDATE ${sql.raw(usersTableName)}
                SET email = pending_email, email_verified = TRUE,
                    email_verification_token = NULL, email_verification_sent_at = NULL,
                    pending_email = NULL, email_change_token = NULL, email_change_sent_at = NULL,
                    updated_at = NOW()
                WHERE id = ${uid} AND email_change_token = ${tokenHash} AND pending_email IS NOT NULL
                RETURNING *
            `));
            const row = result.rows[0] as Record<string, unknown> | undefined;
            return row ? this.mapRowToUser(row) : null;
        } catch (error) {
            // The address was taken while the link waited: the unique index
            // on it says so, and the change does not happen.
            if (extractPgError(error)?.code === "23505") {
                throw ApiError.conflict("Email already registered", "EMAIL_EXISTS");
            }
            throw error;
        }
    }

    /** @see UserRepository.setUserDisabled */
    async setUserDisabled(uid: string, disabled: boolean): Promise<void> {
        if (!(await this.hasDisabledColumn())) {
            throw new ApiError(501, "NOT_SUPPORTED", "The users table has no disabled_at column; restart the server so it is added.");
        }
        const usersTableName = this.getQualifiedUsersTableName();
        await this.withServerContext(async (db) => db.execute(sql`
            UPDATE ${sql.raw(usersTableName)}
            SET disabled_at = ${disabled ? sql`NOW()` : sql`NULL`}, updated_at = NOW()
            WHERE id = ${uid}
        `));
    }

    /**
     * Get user with their roles
     */
    async getUserWithRoles(uid: string): Promise<{ user: UserData; roles: string[] } | null> {
        const user = await this.getUserById(uid);
        if (!user) return null;

        const roles = await this.getUserRoleIds(uid);
        return { user,
            roles };
    }
}


export class RefreshTokenService {
    private refreshTokensTable: CorabasePgTable;
    private usersTable: CorabasePgTable | null;

    constructor(
        private db: PgSqlDatabase,
        tableOrTables?: CorabasePgTable | Partial<AuthSchemaTables>
    ) {
        if (tableOrTables && ((tableOrTables as Partial<AuthSchemaTables>).refreshTokens || (tableOrTables as Partial<AuthSchemaTables>).users)) {
            this.refreshTokensTable = ((tableOrTables as Partial<AuthSchemaTables>).refreshTokens || refreshTokens) as CorabasePgTable;
            this.usersTable = ((tableOrTables as Partial<AuthSchemaTables>).users || users) as CorabasePgTable;
        } else {
            this.refreshTokensTable = (tableOrTables as CorabasePgTable) || asCorabasePgTable(refreshTokens);
            this.usersTable = asCorabasePgTable(users);
        }
    }

    /**
     * Whether the table actually carries a column, so a host application that
     * supplied its own `refresh_tokens` table — one that predates session
     * grouping — degrades instead of throwing on every sign-in.
     */
    private has(column: string): boolean {
        return Boolean((this.refreshTokensTable as Record<string, unknown>)[column]);
    }

    private col(column: string) {
        return this.refreshTokensTable[column];
    }

    /** The columns to read back, narrowed to the ones this table has. */
    private selection() {
        // `AnyPgColumn`, not `Record<string, never>`. `never` is assignable to
        // everything, so the old type made this object fit whatever `.select()`
        // wanted while checking nothing about what was in it — including that
        // these are columns at all. `CorabasePgTable` already indexes to
        // `AnyPgColumn`, so this needs no conversion either way.
        const selection: Record<string, AnyPgColumn> = {
            id: this.refreshTokensTable.id,
            uid: this.refreshTokensTable.uid,
            tokenHash: this.refreshTokensTable.tokenHash,
            expiresAt: this.refreshTokensTable.expiresAt,
            createdAt: this.refreshTokensTable.createdAt,
            userAgent: this.refreshTokensTable.userAgent,
            ipAddress: this.refreshTokensTable.ipAddress
        };
        for (const optional of ["sessionId", "rotatedAt", "revoked", "sessionStartedAt", "aal", "method"]) {
            if (this.has(optional)) selection[optional] = this.col(optional);
        }
        return selection;
    }

    async createToken(
        uid: string,
        tokenHash: string,
        expiresAt: Date,
        userAgent?: string,
        ipAddress?: string,
        session?: RefreshTokenSession
    ): Promise<boolean> {
        // Empty strings rather than NULLs: the device-session UNIQUE constraint
        // that needed them is gone, but sessions-list UIs already render "" as
        // "unknown device" and would start showing blanks otherwise.
        const safeUserAgent = userAgent || "";
        const safeIpAddress = ipAddress || "";

        // A plain INSERT. Rotation ADDS a token; it does not replace a device's
        // row. Two refreshes racing on the same session therefore both succeed
        // and both end holding a usable token, where the previous upsert had
        // them overwrite each other and logged one of the two tabs out.
        const values: Record<string, unknown> = {
            uid,
            tokenHash,
            expiresAt,
            userAgent: safeUserAgent,
            ipAddress: safeIpAddress
        };
        if (session && this.has("sessionId")) values.sessionId = session.id;
        if (session && this.has("sessionStartedAt")) values.sessionStartedAt = session.startedAt;
        // Written on every token of the session, including the ones rotation
        // mints, because refresh reads the level off whichever row was
        // presented. A table without the column degrades to `aal1` on read,
        // which is the restrictive answer rather than a bypass.
        if (session?.aal && this.has("aal")) values.aal = session.aal;
        // The sign-in method, on every token of the session for the same
        // reason: refresh reads it off whichever row was presented.
        if (session?.method && this.has("method")) values.method = session.method;

        // A rotation writes only while the token it replaces is live. Without
        // a `rotatedAt` column `markRotated` deletes that token, so there is
        // no row left to hold the rotation to and the write goes ahead as it
        // always did.
        const parentHash = session?.rotatedFrom && this.has("rotatedAt") ? session.rotatedFrom : undefined;
        if (!parentHash) {
            await this.db.insert(this.refreshTokensTable).values(values);
            return true;
        }
        return await this.db.transaction(async (tx) => {
            // Share-locked until the insert commits. A sign-out that got to
            // the row first has revoked or deleted it by the time this lock is
            // granted, so the read finds nothing; one that comes after waits
            // for this transaction — see `revokeSession`.
            const live = this.has("revoked")
                ? sql`${this.refreshTokensTable.tokenHash} = ${parentHash} AND ${this.col("revoked")} IS NOT TRUE`
                : eq(this.refreshTokensTable.tokenHash, parentHash);
            const [parent] = await tx
                .select({ id: this.refreshTokensTable.id })
                .from(this.refreshTokensTable)
                .where(live)
                .for("share");
            if (!parent) return false;
            await tx.insert(this.refreshTokensTable).values(values);
            return true;
        });
    }

    /**
     * Build a {@link RefreshTokenInfo} out of a row of {@link selection}.
     *
     * `selection()` is assembled at runtime from the columns this table actually
     * has, so drizzle types the row as an open record and nothing static
     * connects it to the interface. Both call sites used to assert the
     * connection — a double cast of `row` to `RefreshTokenInfo` — which claims every
     * optional field is present and correctly typed on a row where, by
     * construction, some of them were never selected.
     *
     * Constructing it says the true thing instead: the five required fields come
     * from columns `selection()` always includes, and each optional one is
     * copied only when the row carries it. A host application's own
     * `refresh_tokens` table predating session grouping is the case this whole
     * class is shaped around, and it is exactly the case the assertion
     * misdescribed.
     */
    private static toInfo(row: Record<string, unknown>): RefreshTokenInfo {
        // node-postgres returns `timestamptz` as a Date; a custom table mapped
        // through a different driver can hand back the ISO string instead.
        const asDate = (value: unknown): Date => value instanceof Date ? value : new Date(String(value));
        const info: RefreshTokenInfo = {
            // Copied as the driver returned them, not coerced. `String(...)`
            // here would turn a missing column into the *string* `"undefined"`,
            // which then travels into comparisons and logs looking like a value;
            // and rejecting a row whose `id` came back as a number would log out
            // every user of a host table that declares it `serial`. Which type a
            // column has is the database's business, and these five are always
            // in `selection()`, so absence is not a case that arises.
            id: row.id as string,
            uid: row.uid as string,
            tokenHash: row.tokenHash as string,
            expiresAt: asDate(row.expiresAt),
            createdAt: asDate(row.createdAt)
        };
        if (row.userAgent !== undefined) info.userAgent = row.userAgent as string | null;
        if (row.ipAddress !== undefined) info.ipAddress = row.ipAddress as string | null;
        if (row.sessionId !== undefined && row.sessionId !== null) info.sessionId = String(row.sessionId);
        if (row.rotatedAt !== undefined) info.rotatedAt = row.rotatedAt === null ? null : asDate(row.rotatedAt);
        if (row.revoked !== undefined) info.revoked = Boolean(row.revoked);
        if (row.sessionStartedAt !== undefined && row.sessionStartedAt !== null) {
            info.sessionStartedAt = asDate(row.sessionStartedAt);
        }
        // Checked rather than asserted, because this one decides an assurance
        // level. The column is a plain text column on a table the host may own,
        // so a value that is neither label is reachable — and asserting the
        // union would have carried it through as if it were one. Anything that
        // is not exactly "aal2" is left unset, which the reader treats as
        // `aal1`: the restrictive answer, as the interface documents.
        if (row.aal === "aal1" || row.aal === "aal2") info.aal = row.aal;
        // A label, not a grant: any non-empty text is carried as it is.
        if (typeof row.method === "string" && row.method.length > 0) info.method = row.method;
        return info;
    }

    async findByHash(tokenHash: string): Promise<RefreshTokenInfo | null> {
        const [token] = await this.db
            .select(this.selection())
            .from(this.refreshTokensTable)
            .where(eq(this.refreshTokensTable.tokenHash, tokenHash));

        return token ? RefreshTokenService.toInfo(token) : null;
    }

    /**
     * Record that a token was rotated away, keeping the row.
     *
     * The row is what lets `/auth/refresh` distinguish "you already used this,
     * here is a fresh one" from "no idea what this is". Deleting it — which is
     * what this used to do — collapsed both into a 401 and signed the user out
     * for the crime of losing a response.
     */
    async markRotated(tokenHash: string): Promise<void> {
        if (!this.has("rotatedAt")) {
            await this.deleteByHash(tokenHash);
            return;
        }
        await this.db
            .update(this.refreshTokensTable)
            .set({ rotatedAt: new Date() })
            .where(eq(this.refreshTokensTable.tokenHash, tokenHash));
    }

    /**
     * Final kill of one sign-in: logout, or revoking a device remotely.
     *
     * Lock first, write second, in one transaction. A rotation in flight
     * holds a share lock on its parent — a row of this session — until the
     * token it mints is committed (see `createToken`), so the lock here waits
     * for it, and the write, being a new statement, reads a snapshot that has
     * that token in it. A lone UPDATE would work from a snapshot taken before
     * the token existed and leave it live: the sign-out a refresh in flight
     * used to undo.
     */
    async revokeSession(sessionId: string): Promise<void> {
        if (!this.has("sessionId")) return;
        const inSession = eq(this.col("sessionId"), sessionId);
        await this.db.transaction(async (tx) => {
            await tx
                .select({ id: this.refreshTokensTable.id })
                .from(this.refreshTokensTable)
                .where(inSession)
                .for("update");
            if (this.has("revoked")) {
                await tx
                    .update(this.refreshTokensTable)
                    .set({ revoked: true, ...(this.has("rotatedAt") ? { rotatedAt: new Date() } : {}) })
                    .where(inSession);
                return;
            }
            await tx.delete(this.refreshTokensTable).where(inSession);
        });
    }

    /**
     * Housekeeping: rotation would otherwise leave a row per refresh forever.
     * Superseded rows are only needed for as long as a straggler might still
     * present them, and expired ones are dead weight everywhere.
     */
    async prune(uid: string, sessionId: string, supersededBefore: Date): Promise<void> {
        const uidCol = this.refreshTokensTable.uid;
        const expiresCol = this.refreshTokensTable.expiresAt;
        if (!this.has("rotatedAt") || !this.has("sessionId")) {
            await this.db.delete(this.refreshTokensTable)
                .where(sql`${uidCol} = ${uid} AND ${expiresCol} < NOW()`);
            return;
        }
        const rotatedCol = this.col("rotatedAt");
        const sessionCol = this.col("sessionId");
        await this.db.delete(this.refreshTokensTable).where(sql`
            ${uidCol} = ${uid}
            AND (
                ${expiresCol} < NOW()
                OR (
                    ${sessionCol} = ${sessionId}
                    AND ${rotatedCol} IS NOT NULL
                    AND ${rotatedCol} < ${supersededBefore}
                )
            )
        `);
    }

    async getTokensValidAfter(uid: string): Promise<Date | null> {
        if (!this.usersTable || !(this.usersTable as Record<string, unknown>).tokensValidAfter) return null;
        const [row] = await this.db
            .select({ tokensValidAfter: this.usersTable.tokensValidAfter })
            .from(this.usersTable)
            .where(eq(this.usersTable.id, uid));
        const value = (row as { tokensValidAfter?: Date | string | null } | undefined)?.tokensValidAfter;
        return value ? new Date(value) : null;
    }

    async setTokensValidAfter(uid: string, at: Date): Promise<void> {
        if (!this.usersTable || !(this.usersTable as Record<string, unknown>).tokensValidAfter) return;
        await this.db
            .update(this.usersTable)
            .set({ tokensValidAfter: at })
            .where(eq(this.usersTable.id, uid));
    }

    async deleteByHash(tokenHash: string): Promise<void> {
        await this.db.delete(this.refreshTokensTable).where(eq(this.refreshTokensTable.tokenHash, tokenHash));
    }

    async deleteAllForUser(uid: string): Promise<void> {
        await this.db.delete(this.refreshTokensTable).where(eq(this.refreshTokensTable.uid, uid));
    }

    async listForUser(uid: string): Promise<RefreshTokenInfo[]> {
        const tokens = await this.db
            .select(this.selection())
            .from(this.refreshTokensTable)
            .where(eq(this.refreshTokensTable.uid, uid))
            .orderBy(this.refreshTokensTable.createdAt);

        return tokens.map(RefreshTokenService.toInfo);
    }

    async deleteById(id: string, uid: string): Promise<void> {
        await this.db.delete(this.refreshTokensTable)
            .where(sql`${this.refreshTokensTable.id} = ${id} AND ${this.refreshTokensTable.uid} = ${uid}`);
    }

    /**
     * Every token past its expiry, whoever holds it. `prune` clears a user's
     * expired rows when that user refreshes; a session nobody comes back to
     * is only ever cleared here.
     */
    async deleteExpired(): Promise<void> {
        await this.db.delete(this.refreshTokensTable)
            .where(sql`${this.refreshTokensTable.expiresAt} < NOW()`);
    }
}

/**
 * Password reset token service
 */
export class PasswordResetTokenService {
    private passwordResetTokensTable: CorabasePgTable;

    constructor(
        private db: PgSqlDatabase,
        tableOrTables?: CorabasePgTable | Partial<AuthSchemaTables>
    ) {
        if (tableOrTables && ((tableOrTables as Partial<AuthSchemaTables>).passwordResetTokens || (tableOrTables as Partial<AuthSchemaTables>).users)) {
            this.passwordResetTokensTable = ((tableOrTables as Partial<AuthSchemaTables>).passwordResetTokens || passwordResetTokens) as CorabasePgTable;
        } else {
            this.passwordResetTokensTable = (tableOrTables as CorabasePgTable) || asCorabasePgTable(passwordResetTokens);
        }
    }

    private getQualifiedPasswordResetTokensTableName(): string {
        const name = getTableName(this.passwordResetTokensTable);
        const schema = getTableConfig(this.passwordResetTokensTable).schema || "public";
        return `"${schema}"."${name}"`;
    }

    /**
     * Create a password reset token
     */
    async createToken(uid: string, tokenHash: string, expiresAt: Date): Promise<void> {
        // Delete any existing unused tokens for this user
        const tableName = this.getQualifiedPasswordResetTokensTableName();
        await this.db.execute(sql`
            DELETE FROM ${sql.raw(tableName)} 
            WHERE uid = ${uid} AND used_at IS NULL
        `);

        await this.db.insert(this.passwordResetTokensTable).values({
            uid,
            tokenHash,
            expiresAt
        });
    }

    /**
     * Find a valid (not expired, not used) token by hash
     */
    async findValidByHash(tokenHash: string): Promise<{ uid: string; expiresAt: Date } | null> {
        const [token] = await this.db
            .select({
                uid: this.passwordResetTokensTable.uid,
                expiresAt: this.passwordResetTokensTable.expiresAt
            })
            .from(this.passwordResetTokensTable)
            .where(eq(this.passwordResetTokensTable.tokenHash, tokenHash)) as Array<{ uid: string; expiresAt: Date }>;

        if (!token) return null;

        // Check if expired or used
        const tableName = this.getQualifiedPasswordResetTokensTableName();
        const result = await this.db.execute(sql`
            SELECT uid, expires_at 
            FROM ${sql.raw(tableName)} 
            WHERE token_hash = ${tokenHash} 
              AND used_at IS NULL 
              AND expires_at > NOW()
        `);

        if (result.rows.length === 0) return null;

        const row = result.rows[0] as { uid: string; expires_at: string | number | Date };
        return {
            uid: row.uid,
            expiresAt: new Date(row.expires_at)
        };
    }

    /**
     * Mark the token used if it is still valid, and say whether this call did.
     *
     * The check and the mark are one statement, so of two requests presenting
     * the same token only one gets `true`.
     */
    async markAsUsed(tokenHash: string): Promise<boolean> {
        const tableName = this.getQualifiedPasswordResetTokensTableName();
        const result = await this.db.execute(sql`
            UPDATE ${sql.raw(tableName)}
            SET used_at = NOW()
            WHERE token_hash = ${tokenHash}
              AND used_at IS NULL
              AND expires_at > NOW()
            RETURNING token_hash
        `);
        return result.rows.length > 0;
    }

    /**
     * Delete all tokens for a user
     */
    async deleteAllForUser(uid: string): Promise<void> {
        await this.db.delete(this.passwordResetTokensTable).where(eq(this.passwordResetTokensTable.uid, uid));
    }

    /**
     * Clean up expired tokens
     */
    async deleteExpired(): Promise<void> {
        const tableName = this.getQualifiedPasswordResetTokensTableName();
        await this.db.execute(sql`
            DELETE FROM ${sql.raw(tableName)} 
            WHERE expires_at < NOW()
        `);
    }
}

/**
 * Magic link token service.
 * Handles magic link token storage for passwordless email login.
 */
export class MagicLinkTokenService {
    private magicLinkTokensTable: CorabasePgTable;

    constructor(
        private db: PgSqlDatabase,
        tableOrTables?: CorabasePgTable | Partial<AuthSchemaTables>
    ) {
        // It ignored its tables and always used the default `corabase` one, so with
        // users in a schema of their own every magic-link sign-in failed with
        // 42P01 — the table had been created beside the other auth tables.
        const given = authTablesOf(tableOrTables)?.magicLinkTokens;
        const schema = authSchemaOf(tableOrTables);
        this.magicLinkTokensTable = given
            ?? asCorabasePgTable(schema === "corabase" ? magicLinkTokens : createAuthSchema(schema).magicLinkTokens);
    }

    private getQualifiedTableName(): string {
        const name = getTableName(this.magicLinkTokensTable);
        const schema = getTableConfig(this.magicLinkTokensTable).schema || "public";
        return `"${schema}"."${name}"`;
    }

    async createToken(uid: string, tokenHash: string, expiresAt: Date): Promise<void> {
        // Delete any existing unused tokens for this user
        const tableName = this.getQualifiedTableName();
        await this.db.execute(sql`
            DELETE FROM ${sql.raw(tableName)} 
            WHERE uid = ${uid} AND used_at IS NULL
        `);

        await this.db.insert(this.magicLinkTokensTable).values({
            uid,
            tokenHash,
            expiresAt
        });
    }

    async findValidByHash(tokenHash: string): Promise<MagicLinkTokenInfo | null> {
        const tableName = this.getQualifiedTableName();
        const result = await this.db.execute(sql`
            SELECT uid, expires_at 
            FROM ${sql.raw(tableName)} 
            WHERE token_hash = ${tokenHash} 
              AND used_at IS NULL 
              AND expires_at > NOW()
        `);

        if (result.rows.length === 0) return null;

        const row = result.rows[0] as { uid: string; expires_at: string | number | Date };
        return {
            uid: row.uid,
            expiresAt: new Date(row.expires_at)
        };
    }

    /** Every link and email code issued to a user, used or not. */
    async deleteAllForUser(uid: string): Promise<void> {
        await this.db.delete(this.magicLinkTokensTable).where(eq(this.magicLinkTokensTable.uid, uid));
    }

    /** Links and email codes past their expiry, used or not. */
    async deleteExpired(): Promise<void> {
        const tableName = this.getQualifiedTableName();
        await this.db.execute(sql`
            DELETE FROM ${sql.raw(tableName)}
            WHERE expires_at < NOW()
        `);
    }

    /**
     * Mark the link or code used if it is still valid, and say whether this
     * call did — in one statement, so of two requests presenting it only one
     * gets `true`.
     */
    async markAsUsed(tokenHash: string): Promise<boolean> {
        const tableName = this.getQualifiedTableName();
        const result = await this.db.execute(sql`
            UPDATE ${sql.raw(tableName)}
            SET used_at = NOW()
            WHERE token_hash = ${tokenHash}
              AND used_at IS NULL
              AND expires_at > NOW()
            RETURNING token_hash
        `);
        return result.rows.length > 0;
    }
}

/**
 * PostgreSQL implementation of TokenRepository.
 * Combines refresh token and password reset token operations.
 */
export class PostgresTokenRepository implements TokenRepository {
    private refreshTokenService: RefreshTokenService;
    private passwordResetTokenService: PasswordResetTokenService;
    private magicLinkTokenService: MagicLinkTokenService;

    constructor(
        private db: PgSqlDatabase,
        tableOrTables?: CorabasePgTable | Partial<AuthSchemaTables>
    ) {
        this.refreshTokenService = new RefreshTokenService(db, tableOrTables);
        this.passwordResetTokenService = new PasswordResetTokenService(db, tableOrTables);
        this.magicLinkTokenService = new MagicLinkTokenService(db, tableOrTables);
    }

    // Refresh token operations

    async createRefreshToken(uid: string, tokenHash: string, expiresAt: Date, userAgent?: string, ipAddress?: string, session?: RefreshTokenSession): Promise<boolean> {
        return this.refreshTokenService.createToken(uid, tokenHash, expiresAt, userAgent, ipAddress, session);
    }

    async markRefreshTokenRotated(tokenHash: string): Promise<void> {
        await this.refreshTokenService.markRotated(tokenHash);
    }

    async revokeRefreshTokenSession(sessionId: string): Promise<void> {
        await this.refreshTokenService.revokeSession(sessionId);
    }

    async pruneRefreshTokens(uid: string, sessionId: string, supersededBefore: Date): Promise<void> {
        await this.refreshTokenService.prune(uid, sessionId, supersededBefore);
    }

    async getTokensValidAfter(uid: string): Promise<Date | null> {
        return this.refreshTokenService.getTokensValidAfter(uid);
    }

    async setTokensValidAfter(uid: string, at: Date): Promise<void> {
        await this.refreshTokenService.setTokensValidAfter(uid, at);
    }

    async findRefreshTokenByHash(tokenHash: string): Promise<RefreshTokenInfo | null> {
        return this.refreshTokenService.findByHash(tokenHash);
    }

    async deleteRefreshToken(tokenHash: string): Promise<void> {
        await this.refreshTokenService.deleteByHash(tokenHash);
    }

    async deleteAllRefreshTokensForUser(uid: string): Promise<void> {
        await this.refreshTokenService.deleteAllForUser(uid);
    }

    async listRefreshTokensForUser(uid: string): Promise<RefreshTokenInfo[]> {
        return this.refreshTokenService.listForUser(uid);
    }

    async deleteRefreshTokenById(id: string, uid: string): Promise<void> {
        await this.refreshTokenService.deleteById(id, uid);
    }

    // Password reset token operations

    async createPasswordResetToken(uid: string, tokenHash: string, expiresAt: Date): Promise<void> {
        await this.passwordResetTokenService.createToken(uid, tokenHash, expiresAt);
    }

    async findValidPasswordResetToken(tokenHash: string): Promise<PasswordResetTokenInfo | null> {
        return this.passwordResetTokenService.findValidByHash(tokenHash);
    }

    async markPasswordResetTokenUsed(tokenHash: string): Promise<boolean> {
        return this.passwordResetTokenService.markAsUsed(tokenHash);
    }

    async deleteAllPasswordResetTokensForUser(uid: string): Promise<void> {
        await this.passwordResetTokenService.deleteAllForUser(uid);
    }

    /**
     * @see TokenRepository.deleteExpiredTokens — reset links, magic links and
     * email codes, and refresh tokens, each past its own expiry.
     */
    async deleteExpiredTokens(): Promise<void> {
        await this.passwordResetTokenService.deleteExpired();
        await this.magicLinkTokenService.deleteExpired();
        await this.refreshTokenService.deleteExpired();
    }

    // Magic link token operations

    async createMagicLinkToken(uid: string, tokenHash: string, expiresAt: Date): Promise<void> {
        await this.magicLinkTokenService.createToken(uid, tokenHash, expiresAt);
    }

    async findValidMagicLinkToken(tokenHash: string): Promise<MagicLinkTokenInfo | null> {
        return this.magicLinkTokenService.findValidByHash(tokenHash);
    }

    async markMagicLinkTokenUsed(tokenHash: string): Promise<boolean> {
        return this.magicLinkTokenService.markAsUsed(tokenHash);
    }

    async deleteAllMagicLinkTokensForUser(uid: string): Promise<void> {
        await this.magicLinkTokenService.deleteAllForUser(uid);
    }
}

/**
 * PostgreSQL implementation of AuthRepository.
 * Combines user, role, and token repository operations.
 * This provides a convenient single-class interface for all auth operations.
 */
export class PostgresAuthRepository implements AuthRepository {
    private userService: UserService;
    private tokenRepository: PostgresTokenRepository;

    private authSchema: string;

    constructor(
        private db: PgSqlDatabase,
        tableOrTables?: CorabasePgTable | Partial<AuthSchemaTables>
    ) {
        this.userService = new UserService(db, tableOrTables);
        this.tokenRepository = new PostgresTokenRepository(db, tableOrTables);
        this.authSchema = authSchemaOf(tableOrTables);
    }

    // User operations (delegate to UserService)

    async createUser(data: CreateUserData): Promise<UserData> {
        return this.userService.createUser(data);
    }

    async getUserById(id: string): Promise<UserData | null> {
        return this.userService.getUserById(id);
    }

    async getUserByEmail(email: string): Promise<UserData | null> {
        return this.userService.getUserByEmail(email);
    }

    async getUserByIdentity(provider: string, providerId: string): Promise<UserData | null> {
        return this.userService.getUserByIdentity(provider, providerId);
    }

    async getUserIdentities(uid: string): Promise<UserIdentityData[]> {
        return this.userService.getUserIdentities(uid);
    }

    async linkUserIdentity(uid: string, provider: string, providerId: string, profileData?: Record<string, unknown>): Promise<void> {
        return this.userService.linkUserIdentity(uid, provider, providerId, profileData);
    }

    async unlinkUserIdentity(uid: string, provider: string, providerId: string): Promise<void> {
        await this.userService.unlinkUserIdentity(uid, provider, providerId);
    }

    async updateUser(id: string, data: Partial<Omit<CreateUserData, "id">>): Promise<UserData | null> {
        return this.userService.updateUser(id, data);
    }

    async deleteUser(id: string): Promise<void> {
        await this.userService.deleteUser(id);
    }

    async listUsers(): Promise<UserData[]> {
        return this.userService.listUsers();
    }

    async listUsersPaginated(options?: ListUsersOptions): Promise<PaginatedUsersResult> {
        return this.userService.listUsersPaginated(options);
    }

    async listGuests(options?: ListGuestsOptions): Promise<PaginatedGuestsResult> {
        return this.userService.listGuests(options);
    }

    async deleteGuest(id: string): Promise<boolean> {
        return this.userService.deleteGuest(id);
    }

    async firstUserIds(limit: number): Promise<string[]> {
        return this.userService.firstUserIds(limit);
    }

    async updatePassword(id: string, passwordHash: string | null): Promise<void> {
        await this.userService.updatePassword(id, passwordHash);
    }

    async setEmailVerified(id: string, verified: boolean): Promise<void> {
        await this.userService.setEmailVerified(id, verified);
    }

    async setVerificationToken(id: string, token: string | null): Promise<void> {
        await this.userService.setVerificationToken(id, token);
    }

    async getUserByVerificationToken(token: string): Promise<UserData | null> {
        return this.userService.getUserByVerificationToken(token);
    }

    async getUserRoleIds(uid: string): Promise<string[]> {
        return this.userService.getUserRoleIds(uid);
    }

    async setUserRoles(uid: string, roleIds: string[]): Promise<void> {
        await this.userService.setUserRoles(uid, roleIds);
    }

    async mergeUserMetadata(uid: string, patch: Record<string, unknown>): Promise<void> {
        await this.userService.mergeUserMetadata(uid, patch);
    }

    async assignDefaultRole(uid: string, roleId: string): Promise<void> {
        await this.userService.assignDefaultRole(uid, roleId);
    }

    async getUserWithRoles(uid: string): Promise<{ user: UserData; roles: string[] } | null> {
        return this.userService.getUserWithRoles(uid);
    }

    async getAccountAccessState(uid: string, sessionId?: string): Promise<AccountAccessState | null> {
        return this.userService.getAccountAccessState(uid, sessionId);
    }

    async setUserDisabled(uid: string, disabled: boolean): Promise<void> {
        await this.userService.setUserDisabled(uid, disabled);
    }

    async setPendingEmailChange(uid: string, change: { email: string; tokenHash: string } | null): Promise<void> {
        await this.userService.setPendingEmailChange(uid, change);
    }

    async getPendingEmailChange(uid: string): Promise<PendingEmailChange | null> {
        return this.userService.getPendingEmailChange(uid);
    }

    async findPendingEmailChange(tokenHash: string): Promise<{ user: UserData; change: PendingEmailChange } | null> {
        return this.userService.findPendingEmailChange(tokenHash);
    }

    async applyPendingEmailChange(uid: string, tokenHash: string): Promise<UserData | null> {
        return this.userService.applyPendingEmailChange(uid, tokenHash);
    }

    // Token operations (delegate to PostgresTokenRepository)

    async createRefreshToken(uid: string, tokenHash: string, expiresAt: Date, userAgent?: string, ipAddress?: string, session?: RefreshTokenSession): Promise<boolean> {
        return this.tokenRepository.createRefreshToken(uid, tokenHash, expiresAt, userAgent, ipAddress, session);
    }

    async markRefreshTokenRotated(tokenHash: string): Promise<void> {
        await this.tokenRepository.markRefreshTokenRotated(tokenHash);
    }

    async revokeRefreshTokenSession(sessionId: string): Promise<void> {
        await this.tokenRepository.revokeRefreshTokenSession(sessionId);
    }

    async pruneRefreshTokens(uid: string, sessionId: string, supersededBefore: Date): Promise<void> {
        await this.tokenRepository.pruneRefreshTokens(uid, sessionId, supersededBefore);
    }

    async getTokensValidAfter(uid: string): Promise<Date | null> {
        return this.tokenRepository.getTokensValidAfter(uid);
    }

    async setTokensValidAfter(uid: string, at: Date): Promise<void> {
        await this.tokenRepository.setTokensValidAfter(uid, at);
    }

    async findRefreshTokenByHash(tokenHash: string): Promise<RefreshTokenInfo | null> {
        return this.tokenRepository.findRefreshTokenByHash(tokenHash);
    }

    async deleteRefreshToken(tokenHash: string): Promise<void> {
        await this.tokenRepository.deleteRefreshToken(tokenHash);
    }

    async deleteAllRefreshTokensForUser(uid: string): Promise<void> {
        await this.tokenRepository.deleteAllRefreshTokensForUser(uid);
    }

    async listRefreshTokensForUser(uid: string): Promise<RefreshTokenInfo[]> {
        return this.tokenRepository.listRefreshTokensForUser(uid);
    }

    async deleteRefreshTokenById(id: string, uid: string): Promise<void> {
        await this.tokenRepository.deleteRefreshTokenById(id, uid);
    }

    async createPasswordResetToken(uid: string, tokenHash: string, expiresAt: Date): Promise<void> {
        await this.tokenRepository.createPasswordResetToken(uid, tokenHash, expiresAt);
    }

    async findValidPasswordResetToken(tokenHash: string): Promise<PasswordResetTokenInfo | null> {
        return this.tokenRepository.findValidPasswordResetToken(tokenHash);
    }

    async markPasswordResetTokenUsed(tokenHash: string): Promise<boolean> {
        return this.tokenRepository.markPasswordResetTokenUsed(tokenHash);
    }

    async deleteAllPasswordResetTokensForUser(uid: string): Promise<void> {
        await this.tokenRepository.deleteAllPasswordResetTokensForUser(uid);
    }

    async deleteExpiredTokens(): Promise<void> {
        await this.tokenRepository.deleteExpiredTokens();
        await this.getMfaService().deleteExpiredChallenges();
    }

    // Magic link token operations

    async createMagicLinkToken(uid: string, tokenHash: string, expiresAt: Date): Promise<void> {
        await this.tokenRepository.createMagicLinkToken(uid, tokenHash, expiresAt);
    }

    async findValidMagicLinkToken(tokenHash: string): Promise<MagicLinkTokenInfo | null> {
        return this.tokenRepository.findValidMagicLinkToken(tokenHash);
    }

    async markMagicLinkTokenUsed(tokenHash: string): Promise<boolean> {
        return this.tokenRepository.markMagicLinkTokenUsed(tokenHash);
    }

    async deleteAllMagicLinkTokensForUser(uid: string): Promise<void> {
        await this.tokenRepository.deleteAllMagicLinkTokensForUser(uid);
    }

    // MFA operations (delegate to MfaService)

    private _mfaService: MfaService | null = null;
    private getMfaService(): MfaService {
        if (!this._mfaService) {
            // In the auth tables' own schema: the default `corabase` made every MFA
            // call fail (42P01) for users declared in a schema of their own.
            this._mfaService = new MfaService(this.db, this.authSchema);
        }
        return this._mfaService;
    }

    async createMfaFactor(uid: string, factorType: "totp", secretEncrypted: string, friendlyName?: string): Promise<MfaFactor> {
        return this.getMfaService().createMfaFactor(uid, factorType, secretEncrypted, friendlyName);
    }

    async getMfaFactors(uid: string): Promise<MfaFactor[]> {
        return this.getMfaService().getMfaFactors(uid);
    }

    async getMfaFactorById(factorId: string): Promise<(MfaFactor & { secretEncrypted: string }) | null> {
        return this.getMfaService().getMfaFactorById(factorId);
    }

    async verifyMfaFactor(factorId: string): Promise<void> {
        return this.getMfaService().verifyMfaFactor(factorId);
    }

    async updateMfaFactorSecret(factorId: string, secretEncrypted: string): Promise<void> {
        return this.getMfaService().updateMfaFactorSecret(factorId, secretEncrypted);
    }

    async deleteMfaFactor(factorId: string, uid: string): Promise<void> {
        return this.getMfaService().deleteMfaFactor(factorId, uid);
    }

    async createMfaChallenge(factorId: string, ipAddress?: string): Promise<MfaChallengeInfo> {
        return this.getMfaService().createMfaChallenge(factorId, ipAddress);
    }

    async getMfaChallengeById(challengeId: string): Promise<MfaChallengeInfo | null> {
        return this.getMfaService().getMfaChallengeById(challengeId);
    }

    async verifyMfaChallenge(challengeId: string): Promise<void> {
        return this.getMfaService().verifyMfaChallenge(challengeId);
    }

    async createRecoveryCodes(uid: string, codeHashes: string[]): Promise<void> {
        return this.getMfaService().createRecoveryCodes(uid, codeHashes);
    }

    async useRecoveryCode(uid: string, codeHash: string): Promise<boolean> {
        return this.getMfaService().useRecoveryCode(uid, codeHash);
    }

    async getUnusedRecoveryCodeCount(uid: string): Promise<number> {
        return this.getMfaService().getUnusedRecoveryCodeCount(uid);
    }

    async deleteAllRecoveryCodes(uid: string): Promise<void> {
        return this.getMfaService().deleteAllRecoveryCodes(uid);
    }

    async hasVerifiedMfaFactors(uid: string): Promise<boolean> {
        return this.getMfaService().hasVerifiedMfaFactors(uid);
    }

    async claimMfaFactorCounter(factorId: string, counter: number): Promise<boolean> {
        return this.getMfaService().claimMfaFactorCounter(factorId, counter);
    }

    async recordMfaChallengeAttempt(challengeId: string): Promise<number> {
        return this.getMfaService().recordMfaChallengeAttempt(challengeId);
    }
}

// =============================================================================
// MFA SERVICE
// =============================================================================

/**
 * PostgreSQL implementation of MfaRepository.
 * Handles all MFA-related database operations.
 */
export class MfaService implements MfaRepository {
    constructor(private db: PgSqlDatabase, private schemaName = "corabase") {}

    private qualify(tableName: string): string {
        return `"${this.schemaName}"."${tableName}"`;
    }

    async createMfaFactor(
        uid: string,
        factorType: "totp",
        secretEncrypted: string,
        friendlyName?: string
    ): Promise<MfaFactor> {
        const tableName = this.qualify("mfa_factors");
        const result = await this.db.execute(sql`
            INSERT INTO ${sql.raw(tableName)} (uid, factor_type, secret_encrypted, friendly_name)
            VALUES (${uid}, ${factorType}, ${secretEncrypted}, ${friendlyName ?? null})
            RETURNING id, uid, factor_type, friendly_name, verified, created_at, updated_at
        `);

        const row = result.rows[0] as Record<string, unknown>;
        return {
            id: row.id as string,
            uid: row.uid as string,
            factorType: row.factor_type as "totp",
            friendlyName: (row.friendly_name as string | null) ?? undefined,
            verified: row.verified as boolean,
            createdAt: new Date(row.created_at as string),
            updatedAt: new Date(row.updated_at as string)
        };
    }

    async getMfaFactors(uid: string): Promise<MfaFactor[]> {
        const tableName = this.qualify("mfa_factors");
        const result = await this.db.execute(sql`
            SELECT id, uid, factor_type, friendly_name, verified, created_at, updated_at
            FROM ${sql.raw(tableName)}
            WHERE uid = ${uid}
            ORDER BY created_at
        `);

        return (result.rows as Array<Record<string, unknown>>).map(row => ({
            id: row.id as string,
            uid: row.uid as string,
            factorType: row.factor_type as "totp",
            friendlyName: (row.friendly_name as string | null) ?? undefined,
            verified: row.verified as boolean,
            createdAt: new Date(row.created_at as string),
            updatedAt: new Date(row.updated_at as string)
        }));
    }

    async getMfaFactorById(factorId: string): Promise<(MfaFactor & { secretEncrypted: string }) | null> {
        const tableName = this.qualify("mfa_factors");
        const result = await this.db.execute(sql`
            SELECT id, uid, factor_type, secret_encrypted, friendly_name, verified, last_used_counter, created_at, updated_at
            FROM ${sql.raw(tableName)}
            WHERE id = ${factorId}
        `);

        if (result.rows.length === 0) return null;

        const row = result.rows[0] as Record<string, unknown>;
        return {
            id: row.id as string,
            uid: row.uid as string,
            factorType: row.factor_type as "totp",
            secretEncrypted: row.secret_encrypted as string,
            friendlyName: (row.friendly_name as string | null) ?? undefined,
            verified: row.verified as boolean,
            // BIGINT comes back as a string from node-postgres.
            lastUsedCounter: row.last_used_counter === null || row.last_used_counter === undefined
                ? null
                : Number(row.last_used_counter),
            createdAt: new Date(row.created_at as string),
            updatedAt: new Date(row.updated_at as string)
        };
    }

    /**
     * Spend a TOTP time step, once and only once.
     *
     * One statement: the `WHERE` is the check, the `UPDATE` is the act, and
     * `RETURNING` reports which of two concurrent requests carrying the same
     * six digits won. Reading the counter and then writing it would let both
     * pass — the exact replay this closes.
     */
    async claimMfaFactorCounter(factorId: string, counter: number): Promise<boolean> {
        const tableName = this.qualify("mfa_factors");
        const result = await this.db.execute(sql`
            UPDATE ${sql.raw(tableName)}
            SET last_used_counter = ${counter}, updated_at = NOW()
            WHERE id = ${factorId}
              AND (last_used_counter IS NULL OR last_used_counter < ${counter})
            RETURNING id
        `);

        return result.rows.length > 0;
    }

    async verifyMfaFactor(factorId: string): Promise<void> {
        const tableName = this.qualify("mfa_factors");
        await this.db.execute(sql`
            UPDATE ${sql.raw(tableName)}
            SET verified = TRUE, updated_at = NOW()
            WHERE id = ${factorId}
        `);
    }

    async updateMfaFactorSecret(factorId: string, secretEncrypted: string): Promise<void> {
        const tableName = this.qualify("mfa_factors");
        await this.db.execute(sql`
            UPDATE ${sql.raw(tableName)}
            SET secret_encrypted = ${secretEncrypted}, updated_at = NOW()
            WHERE id = ${factorId}
        `);
    }

    async deleteMfaFactor(factorId: string, uid: string): Promise<void> {
        const tableName = this.qualify("mfa_factors");
        await this.db.execute(sql`
            DELETE FROM ${sql.raw(tableName)}
            WHERE id = ${factorId} AND uid = ${uid}
        `);
    }

    async createMfaChallenge(factorId: string, ipAddress?: string): Promise<MfaChallengeInfo> {
        const tableName = this.qualify("mfa_challenges");
        // Challenges expire in 5 minutes
        const expiresAt = new Date(Date.now() + 5 * 60 * 1000);
        const result = await this.db.execute(sql`
            INSERT INTO ${sql.raw(tableName)} (factor_id, ip_address, expires_at)
            VALUES (${factorId}, ${ipAddress ?? null}, ${expiresAt})
            RETURNING id, factor_id, created_at, verified_at, ip_address
        `);

        const row = result.rows[0] as Record<string, unknown>;
        return {
            id: row.id as string,
            factorId: row.factor_id as string,
            createdAt: new Date(row.created_at as string),
            verifiedAt: row.verified_at ? new Date(row.verified_at as string) : undefined,
            ipAddress: (row.ip_address as string | null) ?? undefined
        };
    }

    async getMfaChallengeById(challengeId: string): Promise<MfaChallengeInfo | null> {
        const tableName = this.qualify("mfa_challenges");
        const result = await this.db.execute(sql`
            SELECT id, factor_id, created_at, verified_at, ip_address, attempts, expires_at
            FROM ${sql.raw(tableName)}
            WHERE id = ${challengeId} AND expires_at > NOW() AND verified_at IS NULL
        `);

        if (result.rows.length === 0) return null;

        const row = result.rows[0] as Record<string, unknown>;
        return {
            id: row.id as string,
            factorId: row.factor_id as string,
            createdAt: new Date(row.created_at as string),
            verifiedAt: row.verified_at ? new Date(row.verified_at as string) : undefined,
            ipAddress: (row.ip_address as string | null) ?? undefined,
            attempts: Number(row.attempts ?? 0)
        };
    }

    /**
     * Count one guess against a challenge and report the new total. The route
     * claims it before judging the code, so the total it returns is what the
     * cap is decided on.
     *
     * Incremented in the database rather than in the route so that guesses
     * arriving in parallel — the shape any real brute-force takes — cannot
     * share a single increment.
     */
    async recordMfaChallengeAttempt(challengeId: string): Promise<number> {
        const tableName = this.qualify("mfa_challenges");
        const result = await this.db.execute(sql`
            UPDATE ${sql.raw(tableName)}
            SET attempts = attempts + 1
            WHERE id = ${challengeId}
            RETURNING attempts
        `);

        if (result.rows.length === 0) return 0;
        return Number((result.rows[0] as { attempts: number | string }).attempts);
    }

    /** Challenges past their five minutes, answered or not. */
    async deleteExpiredChallenges(): Promise<void> {
        const tableName = this.qualify("mfa_challenges");
        await this.db.execute(sql`
            DELETE FROM ${sql.raw(tableName)}
            WHERE expires_at < NOW()
        `);
    }

    async verifyMfaChallenge(challengeId: string): Promise<void> {
        const tableName = this.qualify("mfa_challenges");
        await this.db.execute(sql`
            UPDATE ${sql.raw(tableName)}
            SET verified_at = NOW()
            WHERE id = ${challengeId}
        `);
    }

    async createRecoveryCodes(uid: string, codeHashes: string[]): Promise<void> {
        const tableName = this.qualify("recovery_codes");
        // Delete existing codes first
        await this.db.execute(sql`
            DELETE FROM ${sql.raw(tableName)} WHERE uid = ${uid}
        `);

        // Insert new codes
        for (const hash of codeHashes) {
            await this.db.execute(sql`
                INSERT INTO ${sql.raw(tableName)} (uid, code_hash)
                VALUES (${uid}, ${hash})
            `);
        }
    }

    async useRecoveryCode(uid: string, codeHash: string): Promise<boolean> {
        const tableName = this.qualify("recovery_codes");
        const result = await this.db.execute(sql`
            UPDATE ${sql.raw(tableName)}
            SET used_at = NOW()
            WHERE uid = ${uid} AND code_hash = ${codeHash} AND used_at IS NULL
            RETURNING id
        `);

        return result.rows.length > 0;
    }

    async getUnusedRecoveryCodeCount(uid: string): Promise<number> {
        const tableName = this.qualify("recovery_codes");
        const result = await this.db.execute(sql`
            SELECT COUNT(*)::int as count FROM ${sql.raw(tableName)}
            WHERE uid = ${uid} AND used_at IS NULL
        `);

        return (result.rows[0] as { count: number }).count;
    }

    async deleteAllRecoveryCodes(uid: string): Promise<void> {
        const tableName = this.qualify("recovery_codes");
        await this.db.execute(sql`
            DELETE FROM ${sql.raw(tableName)} WHERE uid = ${uid}
        `);
    }

    async hasVerifiedMfaFactors(uid: string): Promise<boolean> {
        const tableName = this.qualify("mfa_factors");
        const result = await this.db.execute(sql`
            SELECT COUNT(*)::int as count FROM ${sql.raw(tableName)}
            WHERE uid = ${uid} AND verified = TRUE
        `);

        return (result.rows[0] as { count: number }).count > 0;
    }
}

// =============================================================================
// PostgreSQL Type Aliases (for consistent naming with other implementations)
// =============================================================================

/** PostgreSQL user repository implementation */
export type PostgresUserRepository = UserService;
