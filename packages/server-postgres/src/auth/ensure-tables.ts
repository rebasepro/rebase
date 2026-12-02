import { sql } from "drizzle-orm";
import { logger } from "@corabase/server";
import { isIntegerFamilyType, keyColumns, revokeInternalTableAccess } from "@corabase/common";
import type { TableDescriptor } from "@corabase/types";
import { AUTH_USERS_COLUMNS, authUsersColumnSql } from "../schema/auth-users-columns";
import { RLS_BOOTSTRAP_STATEMENTS, RLS_RUNTIME_LOCK_SQL, rlsRuntimeIsCurrent } from "../schema/rls-bootstrap-sql";
import { internalTablesGrantedToUserRole } from "../security/rls-enforcement";
import { BOOT_LOCK_TIMEOUT_MS } from "../schema/boot-ddl";
import type { PgSqlDatabase } from "../interfaces";
import { CORABASE_FUNCTION_SCHEMA, CORABASE_TABLE_SCHEMA } from "@corabase/types";
import { liftCompatViews } from "../schema/legacy-schema";
import {
    AUTH_SCHEMA_VERSION,
    AuthSchemaVersionError,
    assertAuthSchemaCompatible,
    readAuthSchemaVersion,
    resolveAuthSchema,
    stampAuthSchemaVersion
} from "./schema-version";


/** A string literal for a catalogue lookup. The names come from config, never from a request. */
const literal = (value: string): string => `'${value.replace(/'/g, "''")}'`;

/**
 * Every index name in these schemas, as `schema.name`.
 *
 * `CREATE INDEX IF NOT EXISTS` is not free when the index exists: Postgres
 * takes the table's SHARE lock — which blocks writers, and queues behind any
 * open write transaction — before it looks the name up. So the names are read
 * once and only a missing index is created. Read before anything is created:
 * this function never drops an index, so present then means present now.
 */
async function readIndexNames(db: PgSqlDatabase, schemas: string[]): Promise<Set<string>> {
    const names = new Set<string>();
    const list = [...new Set(schemas)];
    if (list.length === 0) return names;
    const result = await db.execute(sql.raw(
        "SELECT n.nspname AS schema, c.relname AS name FROM pg_class c " +
        "JOIN pg_namespace n ON n.oid = c.relnamespace " +
        `WHERE c.relkind IN ('i', 'I') AND n.nspname IN (${list.map(literal).join(", ")})`
    ));
    for (const row of result.rows as { schema: string; name: string }[]) names.add(`${row.schema}.${row.name}`);
    return names;
}

/**
 * A column default as `information_schema` reports it, reduced to what decides
 * equality: `(gen_random_uuid())::text` and `gen_random_uuid()::text` are the
 * same default, written two ways.
 */
const sameDefault = (actual: string | null, expected: string): boolean =>
    actual !== null && actual.toLowerCase().replace(/[\s()]/g, "") === expected.toLowerCase().replace(/[\s()]/g, "");

/**
 * The plain `token_hash` indexes every era created next to the UNIQUE
 * constraint's own index on the same column. No longer created; dropped where
 * found — see {@link dropDuplicateTokenHashIndexesSql}.
 */
const DUPLICATE_TOKEN_HASH_INDEXES = [
    "idx_refresh_tokens_hash",
    "idx_password_reset_tokens_hash",
    "idx_magic_link_tokens_hash"
] as const;

/**
 * One statement that drops each named index — but only one that covers a
 * single column that a valid, unique, non-partial btree on the same table also
 * leads with. That is the UNIQUE (token_hash) constraint's index, which serves
 * every `token_hash = $1` lookup; a table that somehow lacks it keeps its
 * plain index, so no lookup is ever left without one.
 *
 * `DROP INDEX` takes the table's ACCESS EXCLUSIVE lock, on the tables every
 * sign-in and token refresh touches, so it runs under the boot lock budget
 * (`lock_timeout`, transaction-local to this statement — see `boot-ddl`).
 */
export function dropDuplicateTokenHashIndexesSql(schema: string, names: readonly string[]): string {
    return `
DO $cora_drop_hash_index$
DECLARE duplicate record;
BEGIN
    PERFORM set_config('lock_timeout', '${BOOT_LOCK_TIMEOUT_MS}ms', true);
    FOR duplicate IN
        SELECT ic.relname AS name
        FROM pg_index d
        JOIN pg_class ic ON ic.oid = d.indexrelid
        JOIN pg_namespace n ON n.oid = ic.relnamespace
        WHERE n.nspname = ${literal(schema)}
          AND ic.relname IN (${names.map(literal).join(", ")})
          AND d.indnatts = 1
          AND EXISTS (
              SELECT 1 FROM pg_index o
              JOIN pg_class oc ON oc.oid = o.indexrelid
              JOIN pg_am am ON am.oid = oc.relam
              WHERE o.indrelid = d.indrelid AND o.indexrelid <> d.indexrelid
                AND o.indisvalid AND o.indisunique AND o.indpred IS NULL AND o.indexprs IS NULL
                AND am.amname = 'btree' AND o.indkey[0] = d.indkey[0])
    LOOP
        EXECUTE format('DROP INDEX IF EXISTS %I.%I', ${literal(schema)}, duplicate.name);
    END LOOP;
END
$cora_drop_hash_index$`.trim();
}

/**
 * The SQL type every auth table's `uid` foreign key is declared with, from the
 * users table's key column: `UUID` for a uuid key, `INTEGER` for the integer
 * family (serials and identities included), `TEXT` for anything else.
 *
 * Read from the key column's type. It used to be read from `isId` on a
 * property named `id` — `"uuid"` or `"increment"` — so a key declared any
 * other way (an integer the caller gives, a key not named `id`) was typed
 * `TEXT` and every `uid` foreign key with it.
 */
export function authUidSqlType(table: TableDescriptor | undefined): "UUID" | "INTEGER" | "TEXT" {
    const key = table ? keyColumns(table)[0] : undefined;
    if (!key) return "TEXT";
    if (key.type.kind === "uuid") return "UUID";
    return isIntegerFamilyType(key.type) ? "INTEGER" : "TEXT";
}

/**
 * Auto-create auth tables if they don't exist.
 *
 * @param db    — Drizzle database instance
 * @param table — The descriptor of the table defined with `defineAuthTable`.
 *                When omitted, a default `corabase.users` table is created.
 */
export async function ensureAuthTablesExist(db: PgSqlDatabase, table?: TableDescriptor): Promise<void> {
    logger.debug("🔍 Checking auth tables...");

    // Before anything else, and deliberately outside the catch below: refuse to
    // run against a database that a newer framework version has already
    // migrated. Everything past this point is best-effort by design, which is
    // exactly the wrong posture for an incompatibility that would otherwise
    // surface as a fully booted server failing every login.
    await assertAuthSchemaCompatible(db, resolveAuthSchema(table));

    // Put back, whatever happens below, the compatibility views a pending
    // migration needed out of its way (see the lift further down).
    let restoreCompatViews: (() => Promise<void>) | undefined;
    try {
        // The users table's name and key type, from its descriptor.
        const resolvedTable = table ? table.table : "users";
        const usersSchema = table ? table.schema : CORABASE_TABLE_SCHEMA;
        const usersTableName = usersSchema === "public"
            ? `"${resolvedTable}"`
            : `"${usersSchema}"."${resolvedTable}"`;
        let userIdType: string = authUidSqlType(table);

        // Introspect the database to find the actual type of usersTableName's ID column if the table exists
        try {
            const result = await db.execute(sql`
                SELECT data_type 
                FROM information_schema.columns 
                WHERE table_schema = ${usersSchema} 
                  AND table_name = ${resolvedTable} 
                  AND column_name = 'id'
            `);
            if (result && result.rows && result.rows.length > 0) {
                const dbType = String((result.rows[0] as { data_type: string }).data_type).toUpperCase();
                if (dbType === "UUID") {
                    userIdType = "UUID";
                } else if (dbType === "INTEGER" || dbType === "SMALLINT" || dbType === "BIGINT") {
                    userIdType = "INTEGER";
                } else {
                    userIdType = "TEXT";
                }
                logger.debug(`✨ Detected ${usersTableName}.id type from database: ${dbType}. Using user_id type: ${userIdType}`);
            }
        } catch (err) {
            // Ignore introspection errors, fallback to derived/default type
            logger.warn(`⚠️ Failed to introspect ${usersTableName}.id type from database, falling back to config type: ${userIdType}`, { error: err });
        }


        // ── Create schemas (idempotent) ──────────────────────────────────
        if (usersSchema !== "public") {
            await db.execute(sql`CREATE SCHEMA IF NOT EXISTS ${sql.raw(usersSchema)}`);
        }
        const authSchema = usersSchema === "public" ? CORABASE_TABLE_SCHEMA : usersSchema;
        if (authSchema !== usersSchema) await db.execute(sql`CREATE SCHEMA IF NOT EXISTS ${sql.raw(authSchema)}`);
        // The helper functions' schema, created below.
        await db.execute(sql`CREATE SCHEMA IF NOT EXISTS ${sql.raw(CORABASE_FUNCTION_SCHEMA)}`);
        const indexNames = await readIndexNames(db, [usersSchema, authSchema]);
        const runRaw = async (text: string): Promise<Record<string, unknown>[]> =>
            (await db.execute(sql.raw(text))).rows as Record<string, unknown>[];
        // A moved database carries views over these tables (`rebase.<table>`,
        // `cora.<table>`), and a view pins the columns a migration below may
        // retype. Only when migrations are pending, which a database 0.39 left
        // is not.
        if (authSchema === CORABASE_TABLE_SCHEMA) {
            const stamped = await readAuthSchemaVersion(db, authSchema).catch(() => null);
            if (stamped === null || stamped < AUTH_SCHEMA_VERSION) restoreCompatViews = await liftCompatViews(runRaw);
        }
        /** Create an index only when it is missing — see {@link readIndexNames}. */
        const ensureIndex = async (schema: string, name: string, statement: ReturnType<typeof sql>): Promise<void> => {
            if (indexNames.has(`${schema}.${name}`)) return;
            await db.execute(statement);
        };
        const userIdentitiesTable = `"${authSchema}"."user_identities"`;
        const refreshTokensTableName = `"${authSchema}"."refresh_tokens"`;
        const passwordResetTokensTableName = `"${authSchema}"."password_reset_tokens"`;
        const appConfigTableName = `"${authSchema}"."app_config"`;

        // ── Create users table (idempotent) ─────────────────────────────
        // The users table MUST be created before any dependent auth tables
        // (user_identities, refresh_tokens, etc.) because they all hold
        // foreign keys referencing users(id).  When a developer runs
        // `pnpm dev` for the first time without `db:migrate`, this ensures
        // the server can self-bootstrap.
        const idDefault = userIdType === "UUID"
            ? "DEFAULT gen_random_uuid()"
            : userIdType === "INTEGER"
                ? "GENERATED ALWAYS AS IDENTITY"
                : "DEFAULT gen_random_uuid()::text";

        // Identifiers for the constraint and indexes reconciled further down.
        // Derived from the resolved table name so two auth tables in different
        // schemas cannot collide, and truncated to Postgres's 63-byte identifier
        // limit here rather than letting the server truncate silently — the
        // `IF NOT EXISTS` guards below have to compare against the same name
        // Postgres actually stored, or they re-run forever.
        const authIdentifier = (suffix: string) => `${resolvedTable}_${suffix}`.slice(0, 63);
        const emailLengthConstraint = `"${authIdentifier("email_length_check")}"`;
        const emailLowerUniqueIndex = authIdentifier("email_lower_key");
        const verificationTokenIndex = authIdentifier("email_verification_token_idx");
        const emailChangeTokenIndex = authIdentifier("email_change_token_idx");

        // Every string column here is TEXT, deliberately. In Postgres VARCHAR(n)
        // and TEXT are the same type with the same storage and the same
        // performance; the only difference is a length check, and none of these
        // columns wants one. The widths this table used to carry were inherited
        // MySQL habit (255) and they were all wrong in the same direction —
        // `password_hash VARCHAR(255)` against a 193-char scrypt string left 62
        // characters of headroom in front of a KEY_LENGTH constant living in
        // another package, and `photo_url VARCHAR(500)` rejected the `data:` URIs
        // and long signed URLs that OAuth providers hand back. A limit worth
        // having is a CHECK — alterable without a table rewrite, unlike a type
        // modifier — which is why `email` has one and nothing else does.
        //
        // The column list comes from AUTH_USERS_COLUMNS rather than being spelled
        // out here, because this is not the only place that creates this table:
        // `db push` and the boot-time collection ensure do too, and when the
        // three lists were maintained separately they disagreed and boot order
        // silently decided which shape the database got. The `email` CHECK is
        // appended rather than listed there — it is a named constraint the
        // migration below has to be able to add separately, `NOT VALID`, to a
        // table that already holds rows.
        const usersColumnDdl = AUTH_USERS_COLUMNS
            .map((spec) => spec.column === "email"
                ? `${spec.column} ${authUsersColumnSql(spec)} CONSTRAINT ${emailLengthConstraint} CHECK (length(email) <= 320)`
                : `${spec.column} ${authUsersColumnSql(spec)}`)
            .join(",\n                ");
        await db.execute(sql`
            CREATE TABLE IF NOT EXISTS ${sql.raw(usersTableName)} (
                id ${sql.raw(userIdType)} PRIMARY KEY ${sql.raw(idDefault)},
                ${sql.raw(usersColumnDdl)}
            )
        `);

        // ── Migration: auth FK column user_id → uid, phase 1 (expand) ───────
        // Must run BEFORE the dependent tables below: CREATE TABLE IF NOT
        // EXISTS never revisits an existing table, so a database provisioned
        // before this migration still lacks `uid` — and the
        // CREATE INDEX ... (uid) statements that follow would fail on it.
        //
        // Deliberately NOT a plain RENAME. Both Cloud Run and Kubernetes roll
        // deploys, so old and new pods serve the same database at the same time,
        // and a rollback puts old code back in front of a migrated database. A
        // rename breaks every auth query on whichever side is out of step.
        // Instead: add `uid`, backfill it, drop the NOT NULL on `user_id`, and
        // keep the two in sync with a trigger, so a backend of either era can
        // read and write. `scripts/drop-legacy-auth-user-id.sql` removes the
        // column once no old backend remains (phase 2, contract).
        //
        // Idempotent throughout: every step is guarded on catalogue state.
        const legacyFkTables = [
            "user_identities",
            "refresh_tokens",
            "password_reset_tokens",
            "magic_link_tokens",
            "mfa_factors",
            "recovery_codes"
        ];

        // Only on a database that actually carries the legacy column. This whole
        // block is a 0.x compatibility shim, and it used to run unconditionally —
        // so every brand-new database was provisioned with a trigger function
        // written to reconcile a column it can never have, permanently, as part
        // of its first boot. A fresh install should not ship someone else's
        // migration history.
        // The table list is inlined rather than bound: drizzle expands a JS
        // array into a parameter TUPLE — `ANY(($2, $3, …))` — which Postgres
        // rejects, and the thrown error is swallowed by the catch around this
        // whole function, so auth would silently stop provisioning. These are
        // module-level constants, not input.
        const legacyFkTableList = legacyFkTables.map(t => `'${t}'`).join(", ");
        const legacyUserIdPresent = await db.execute(sql`
            SELECT 1
            FROM information_schema.columns
            WHERE table_schema = ${authSchema}
              AND table_name IN (${sql.raw(legacyFkTableList)})
              AND column_name = 'user_id'
            LIMIT 1
        `);

        if (legacyUserIdPresent.rows.length > 0) {
            await db.execute(sql`
                CREATE OR REPLACE FUNCTION ${sql.raw(`"${authSchema}"`)}.sync_uid_user_id() RETURNS trigger AS $$
                BEGIN
                    IF NEW.uid IS NULL AND NEW.user_id IS NOT NULL THEN
                        NEW.uid := NEW.user_id;
                    ELSIF NEW.user_id IS NULL AND NEW.uid IS NOT NULL THEN
                        NEW.user_id := NEW.uid;
                    END IF;
                    RETURN NEW;
                END $$ LANGUAGE plpgsql
            `);
        }

        for (const authTable of legacyUserIdPresent.rows.length > 0 ? legacyFkTables : []) {
            const qualified = `"${authSchema}"."${authTable}"`;
            await db.execute(sql`
                DO $$
                DECLARE
                    has_legacy boolean;
                    has_uid    boolean;
                BEGIN
                    SELECT
                        bool_or(column_name = 'user_id'),
                        bool_or(column_name = 'uid')
                    INTO has_legacy, has_uid
                    FROM information_schema.columns
                    WHERE table_schema = ${sql.raw(`'${authSchema}'`)}
                      AND table_name = ${sql.raw(`'${authTable}'`)};

                    -- Table absent, or already uid-only (a fresh install, or
                    -- phase 2 already run): nothing to do.
                    IF has_legacy IS NOT TRUE THEN
                        RETURN;
                    END IF;

                    IF has_uid IS NOT TRUE THEN
                        EXECUTE ${sql.raw(`'ALTER TABLE ${qualified} ADD COLUMN uid ${userIdType} REFERENCES ${usersTableName}(id) ON DELETE CASCADE'`)};
                        EXECUTE ${sql.raw(`'UPDATE ${qualified} SET uid = user_id WHERE uid IS NULL'`)};
                        EXECUTE ${sql.raw(`'CREATE INDEX IF NOT EXISTS idx_${authTable}_uid ON ${qualified}(uid)'`)};
                    END IF;

                    -- New code inserts uid and never user_id, so the legacy
                    -- column can no longer be NOT NULL. The trigger below
                    -- backfills it, but the constraint is checked first.
                    EXECUTE ${sql.raw(`'ALTER TABLE ${qualified} ALTER COLUMN user_id DROP NOT NULL'`)};

                    EXECUTE ${sql.raw(`'DROP TRIGGER IF EXISTS sync_uid_user_id ON ${qualified}'`)};
                    EXECUTE ${sql.raw(`'CREATE TRIGGER sync_uid_user_id BEFORE INSERT OR UPDATE ON ${qualified} FOR EACH ROW EXECUTE FUNCTION "${authSchema}".sync_uid_user_id()'`)};
                END $$
            `);
        }

        // ── Create dependent auth tables (idempotent) ───────────────────

        // Create user_identities table
        await db.execute(sql`
            CREATE TABLE IF NOT EXISTS ${sql.raw(userIdentitiesTable)} (
                id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
                uid ${sql.raw(userIdType)} NOT NULL REFERENCES ${sql.raw(usersTableName)}(id) ON DELETE CASCADE,
                provider TEXT NOT NULL,
                provider_id TEXT NOT NULL,
                profile_data JSONB,
                created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
                updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
                UNIQUE(provider, provider_id)
            )
        `);

        // Create indexes on user_identities
        await ensureIndex(authSchema, "idx_user_identities_user", sql`
            CREATE INDEX IF NOT EXISTS idx_user_identities_user
            ON ${sql.raw(userIdentitiesTable)}(uid)
        `);


        // Create refresh tokens table. One row per TOKEN, grouped into a
        // sign-in by session_id — deliberately without a uniqueness rule on
        // (uid, user_agent, ip_address); see the schema module for why that
        // constraint had to go.
        await db.execute(sql`
            CREATE TABLE IF NOT EXISTS ${sql.raw(refreshTokensTableName)} (
                id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
                uid ${sql.raw(userIdType)} NOT NULL REFERENCES ${sql.raw(usersTableName)}(id) ON DELETE CASCADE,
                session_id TEXT NOT NULL DEFAULT gen_random_uuid()::text,
                token_hash TEXT NOT NULL UNIQUE,
                expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
                revoked BOOLEAN DEFAULT FALSE NOT NULL,
                rotated_at TIMESTAMP WITH TIME ZONE,
                session_started_at TIMESTAMP WITH TIME ZONE DEFAULT NOW() NOT NULL,
                user_agent TEXT,
                ip_address TEXT,
                created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
            )
        `);

        // Create index on uid for cleanup operations
        await ensureIndex(authSchema, "idx_refresh_tokens_user", sql`
            CREATE INDEX IF NOT EXISTS idx_refresh_tokens_user
            ON ${sql.raw(refreshTokensTableName)}(uid)
        `);

        // Create password reset tokens table
        await db.execute(sql`
            CREATE TABLE IF NOT EXISTS ${sql.raw(passwordResetTokensTableName)} (
                id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
                uid ${sql.raw(userIdType)} NOT NULL REFERENCES ${sql.raw(usersTableName)}(id) ON DELETE CASCADE,
                token_hash TEXT NOT NULL UNIQUE,
                expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
                used_at TIMESTAMP WITH TIME ZONE,
                created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
            )
        `);

        // Create index on uid for password reset cleanup
        await ensureIndex(authSchema, "idx_password_reset_tokens_user", sql`
            CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_user
            ON ${sql.raw(passwordResetTokensTableName)}(uid)
        `);

        // Create magic link tokens table
        const magicLinkTokensTableName = `"${authSchema}"."magic_link_tokens"`;
        await db.execute(sql`
            CREATE TABLE IF NOT EXISTS ${sql.raw(magicLinkTokensTableName)} (
                id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
                uid ${sql.raw(userIdType)} NOT NULL REFERENCES ${sql.raw(usersTableName)}(id) ON DELETE CASCADE,
                token_hash TEXT NOT NULL UNIQUE,
                expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
                used_at TIMESTAMP WITH TIME ZONE,
                created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
            )
        `);

        // Create index on uid for magic link cleanup
        await ensureIndex(authSchema, "idx_magic_link_tokens_user", sql`
            CREATE INDEX IF NOT EXISTS idx_magic_link_tokens_user
            ON ${sql.raw(magicLinkTokensTableName)}(uid)
        `);

        // Every lookup on the three token tables is `token_hash = $1`, which
        // the index behind each table's UNIQUE (token_hash) answers. Every era
        // also created `idx_<table>_hash`, a second btree on the same column,
        // which each sign-in, refresh, reset and magic link paid to maintain
        // and never used. Dropped where present — read from the catalogue
        // above, so a database without them issues nothing.
        const duplicateHashIndexes = DUPLICATE_TOKEN_HASH_INDEXES.filter(name => indexNames.has(`${authSchema}.${name}`));
        if (duplicateHashIndexes.length > 0) {
            try {
                await db.execute(sql.raw(dropDuplicateTokenHashIndexesSql(authSchema, duplicateHashIndexes)));
            } catch (err) {
                // Redundant, not wrong: a table whose lock another session
                // held for the whole budget keeps its extra index until a
                // later boot drops it.
                logger.warn(
                    `⚠️ Left the duplicate token-hash index(es) ${duplicateHashIndexes.join(", ")} in place for now: ` +
                    (err instanceof Error ? err.message : String(err))
                );
            }
        }

        // Create app config table
        await db.execute(sql`
            CREATE TABLE IF NOT EXISTS ${sql.raw(appConfigTableName)} (
                key TEXT PRIMARY KEY,
                value JSONB NOT NULL,
                updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
            )
        `);

        // The RLS helper functions every generated policy calls. They live in
        // `cora`, beside `corabase` and its tables — the two schemas Corabase
        // creates in a user's database. Advisory-locked so concurrent HMR
        // reloads cannot race on `CREATE OR REPLACE`.
        //
        // The same statements the migration preamble carries, from the same
        // constant — these definitions being identical across the boot path and
        // the migration stream is the whole point of having them in one place.
        // One call per statement: this handle speaks the extended query
        // protocol, which rejects multi-command strings.
        //
        // Only when the catalogue says they differ: replacing an unchanged
        // function still rewrites it, and invalidates every cached plan a
        // policy calling it is part of. See `rlsRuntimeIsCurrent`.
        if (!await rlsRuntimeIsCurrent(runRaw).catch(() => false)) {
            await db.transaction(async (tx) => {
                await tx.execute(sql.raw(RLS_RUNTIME_LOCK_SQL));
                for (const statement of RLS_BOOTSTRAP_STATEMENTS) {
                    await tx.execute(sql.raw(statement));
                }
            });
        }

        // Seed default roles if none exist
        // (no-op: roles are now stored inline on the users table)

        // ── Migration: reconcile the full users column set (safe for existing tables) ──
        // CREATE TABLE IF NOT EXISTS never revisits an existing table, so a
        // database provisioned by an older framework era is missing every
        // column added since. Each column the auth services read or write must
        // be back-filled here, or upgraded deployments break on the first
        // statement that references it.
        //
        // `email` is skipped: it has existed since the first era, so it is never
        // the missing one, and `ADD COLUMN … NOT NULL` with no default fails on
        // a table with rows.
        //
        // Only the columns the table is missing are added. `ADD COLUMN IF NOT
        // EXISTS` on a column that exists changes nothing and still queues for
        // the table's ACCESS EXCLUSIVE lock — on the table every sign-in reads —
        // and it ran for every column on every boot.
        type UsersColumnRow = {
            column_name: string;
            data_type: string;
            is_nullable: "YES" | "NO";
            column_default: string | null;
        };
        // Which of the columns the table actually has. An adopted table — one
        // this framework did not create, which the column-name resolution in
        // `services.ts` exists to support — may be missing any of them, and every
        // statement past this point has to tolerate that rather than abort the
        // whole migration block.
        const readUsersColumns = async (): Promise<UsersColumnRow[]> => (await db.execute(sql`
            SELECT column_name, data_type, is_nullable, column_default
            FROM information_schema.columns
            WHERE table_schema = ${usersSchema} AND table_name = ${resolvedTable}
        `)).rows as UsersColumnRow[];
        let usersColumnRows = await readUsersColumns();
        const usersColumnsBefore = new Set(usersColumnRows.map(row => row.column_name));
        let usersColumnsAdded = false;
        for (const spec of AUTH_USERS_COLUMNS) {
            if (spec.column === "email") continue;
            if (usersColumnsBefore.has(spec.column)) continue;
            await db.execute(sql`
                ALTER TABLE ${sql.raw(usersTableName)}
                ADD COLUMN IF NOT EXISTS ${sql.raw(`${spec.column} ${authUsersColumnSql(spec)}`)}
            `);
            usersColumnsAdded = true;
        }
        if (usersColumnsAdded) usersColumnRows = await readUsersColumns();
        const usersColumnTypes = new Map(usersColumnRows.map(row => [row.column_name, row.data_type]));
        const usersColumnState = new Map(usersColumnRows.map(row => [row.column_name, row]));

        // ── Migration: restore defaults and NOT NULL that another creator dropped ──
        // `ADD COLUMN IF NOT EXISTS` above only creates what is MISSING. A column
        // that exists with the wrong shape stays wrong forever — and until
        // AUTH_USERS_COLUMNS became the single source, that was the normal
        // outcome rather than an edge case: whichever of `db push`, boot-ensure
        // and this function reached the table first decided its constraints, so
        // a managed deploy ended up with a nullable `email`, a `roles` with no
        // `'{}'` default, and an `email_verified` that could be NULL.
        //
        // Ordered DEFAULT → back-fill → SET NOT NULL, because SET NOT NULL is
        // checked against existing rows: without the back-fill it throws on the
        // very databases that need it. `email` can carry no default, so a NULL
        // there is not repairable automatically — say so and leave the column
        // alone rather than inventing an address.
        for (const spec of AUTH_USERS_COLUMNS) {
            const state = usersColumnState.get(spec.column);
            if (!state) continue;

            if (spec.default !== undefined && state.column_default === null) {
                await db.execute(sql`
                    ALTER TABLE ${sql.raw(usersTableName)}
                    ALTER COLUMN ${sql.raw(`"${spec.column}"`)} SET DEFAULT ${sql.raw(spec.default)}
                `);
                logger.info(`🔧 Restored the default on ${usersTableName}.${spec.column}`);
            }

            if (!spec.notNull || state.is_nullable !== "YES") continue;

            if (spec.default !== undefined) {
                await db.execute(sql`
                    UPDATE ${sql.raw(usersTableName)}
                    SET ${sql.raw(`"${spec.column}"`)} = ${sql.raw(spec.default)}
                    WHERE ${sql.raw(`"${spec.column}"`)} IS NULL
                `);
            }
            try {
                await db.execute(sql`
                    ALTER TABLE ${sql.raw(usersTableName)}
                    ALTER COLUMN ${sql.raw(`"${spec.column}"`)} SET NOT NULL
                `);
                logger.info(`🔧 Restored NOT NULL on ${usersTableName}.${spec.column}`);
            } catch (err) {
                logger.warn(
                    `⚠️ ${usersTableName}.${spec.column} should be NOT NULL but still holds NULLs, so the ` +
                    "constraint was not applied. Fill or remove those rows and restart: " +
                    (err instanceof Error ? err.message : String(err))
                );
            }
        }

        // ── Migration: VARCHAR(n) → TEXT on the users string columns ────────
        // Tables created before the widths came off still carry them. Postgres
        // treats varchar(n) → text as binary-coercible with no stricter
        // constraint, so this is a catalogue-only change: no table rewrite, no
        // index rebuild, just a brief ACCESS EXCLUSIVE lock. Guarded on the
        // current type so it runs once and is a pure catalogue read thereafter.
        const widen = ["email", "display_name", "photo_url", "password_hash", "email_verification_token"]
            .filter(column => usersColumnTypes.get(column) === "character varying");
        // A retype is refused while a view selects the column, and a database
        // moved from `rebase` (0.40) carries `rebase.users AS SELECT * FROM
        // corabase.users`. The lift above keys on the stamp, which the move raises
        // to 3 for a database stamped 2 — one 0.11/0.12 left, still VARCHAR —
        // so it never ran and every boot failed here, skipping every auth
        // migration after this one. Lift for what is pending, here.
        if (widen.length > 0 && authSchema === CORABASE_TABLE_SCHEMA && !restoreCompatViews) {
            restoreCompatViews = await liftCompatViews(runRaw);
        }
        for (const column of widen) {
            await db.execute(sql`
                ALTER TABLE ${sql.raw(usersTableName)}
                ALTER COLUMN ${sql.raw(`"${column}"`)} TYPE TEXT
            `);
            logger.info(`🔧 Widened ${usersTableName}.${column} from VARCHAR(n) to TEXT`);
        }

        // ── Migration: case-insensitive email identity ──────────────────────
        // `getUserByEmail` has always searched `email.toLowerCase()` while the
        // write path stored whatever it was handed, leaving normalisation to a
        // convention every caller had to remember. A row that reached the table
        // with mixed case is then invisible to every lookup — the account exists,
        // login reports no such user, and the plain UNIQUE on `email` does not
        // stop a second row differing only in case, because it compares bytes.
        //
        // Fixed on both sides: `mapPayload` now folds on write, and this index
        // makes the database agree. A unique index on lower(email) is strictly
        // stronger than the byte-exact UNIQUE that older tables carry, so the
        // old constraint is left alone — it can no longer fire on anything the
        // new one would allow.
        //
        // Deliberately no AUTH_SCHEMA_VERSION bump: a runtime that predates this
        // migration keeps working against the migrated table (all of its own
        // write paths already lower-cased), which is exactly the additive case
        // the version stamp is documented not to cover.
        if (usersColumnTypes.has("email")) {
            if (!indexNames.has(`${usersSchema}.${emailLowerUniqueIndex}`)) {
                // Case-collisions already in the table would make the unique
                // index impossible to build. Report them and leave the table
                // alone: the next boot retries, so fixing the rows is all the
                // operator has to do. Failing loudly beats folding the emails
                // and letting CREATE INDEX pick which account survives.
                const collisions = await db.execute(sql`
                    SELECT lower(email) AS normalized, count(*)::int AS occurrences
                    FROM ${sql.raw(usersTableName)}
                    WHERE email IS NOT NULL
                    GROUP BY lower(email)
                    HAVING count(*) > 1
                    LIMIT 10
                `);
                if (collisions.rows.length > 0) {
                    const sample = (collisions.rows as { normalized: string; occurrences: number }[])
                        .map(row => `${row.normalized} (×${row.occurrences})`)
                        .join(", ");
                    logger.error(
                        `❌ Cannot enforce case-insensitive email uniqueness on ${usersTableName}: ` +
                        `these addresses already exist more than once, differing only in case — ${sample}. ` +
                        "Merge or delete the duplicates and restart; until then two accounts can share " +
                        "one address and only the lower-cased one is reachable by login."
                    );
                } else {
                    const folded = await db.execute(sql`
                        UPDATE ${sql.raw(usersTableName)}
                        SET email = lower(email)
                        WHERE email IS NOT NULL AND email <> lower(email)
                    `);
                    if (folded.rowCount) {
                        logger.info(`🔧 Lower-cased ${folded.rowCount} email address(es) in ${usersTableName}`);
                    }
                    await db.execute(sql`
                        CREATE UNIQUE INDEX IF NOT EXISTS ${sql.raw(`"${emailLowerUniqueIndex}"`)}
                        ON ${sql.raw(usersTableName)} (lower(email))
                    `);
                    logger.info(`✅ Email uniqueness on ${usersTableName} is now case-insensitive`);
                }
            }
        }

        // ── Migration: bound the email column's length ──────────────────────
        // The only length limit on this table worth keeping. 320 is the RFC 5321
        // maximum (64-char local part + @ + 255-char domain), and it matters here
        // beyond tidiness: `email` carries a btree index, and a sufficiently long
        // value fails index insertion with an error that says nothing about
        // email. NOT VALID so an adopted table with a long row still migrates —
        // it binds all new writes, which is the part that matters.
        if (usersColumnTypes.has("email")) {
            const checkPresent = await db.execute(sql`
                SELECT 1 FROM pg_constraint c
                JOIN pg_class t ON t.oid = c.conrelid
                JOIN pg_namespace n ON n.oid = t.relnamespace
                WHERE n.nspname = ${usersSchema}
                  AND t.relname = ${resolvedTable}
                  AND c.conname = ${authIdentifier("email_length_check")}
            `);
            if (checkPresent.rows.length === 0) {
                await db.execute(sql`
                    ALTER TABLE ${sql.raw(usersTableName)}
                    ADD CONSTRAINT ${sql.raw(emailLengthConstraint)} CHECK (length(email) <= 320) NOT VALID
                `);
            }
        }

        // ── Index: email verification token lookups ─────────────────────────
        // `getUserByVerificationToken` filters on this column, which had no
        // index — every click of a verification link was a sequential scan of
        // the whole users table. Partial, because the column is NULL for every
        // user who is not mid-verification, which is nearly all of them.
        if (usersColumnTypes.has("email_verification_token")) {
            await ensureIndex(usersSchema, verificationTokenIndex, sql`
                CREATE INDEX IF NOT EXISTS ${sql.raw(`"${verificationTokenIndex}"`)}
                ON ${sql.raw(usersTableName)} (email_verification_token)
                WHERE email_verification_token IS NOT NULL
            `);
        }
        // The same for the address-change link, which is looked up the same way.
        if (usersColumnTypes.has("email_change_token")) {
            await ensureIndex(usersSchema, emailChangeTokenIndex, sql`
                CREATE INDEX IF NOT EXISTS ${sql.raw(`"${emailChangeTokenIndex}"`)}
                ON ${sql.raw(usersTableName)} (email_change_token)
                WHERE email_change_token IS NOT NULL
            `);
        }

        // ── Migration: refresh_tokens become session-scoped, rotation-safe ──
        // Two shapes are reconciled here, on EVERY table named refresh_tokens
        // in whatever schema it lives (a database provisioned by an older era
        // can carry the table in a different schema than the one this run
        // derives, and auth would then read a table nobody migrated):
        //
        //   1. The new columns. A token is now a member of a session
        //      (`session_id`) and is retained after rotation (`revoked`,
        //      `rotated_at`) so a replayed token can be recognised instead of
        //      looking like a forgery. `session_started_at` is carried across
        //      rotations so `users.tokens_valid_after` cannot be outrun.
        //   2. The removal of `unique_device_session`. It made (uid,
        //      user_agent, ip_address) the identity of a session, which evicted
        //      a second browser profile behind one NAT and churned rows as
        //      phones changed networks. UA and IP are metadata now.
        //
        // Every existing row is adopted rather than dropped: it keeps its
        // token_hash, gets a session of its own, and stays unrevoked — so the
        // sessions live in browsers right now survive the upgrade rather than
        // everyone being signed out by the fix for being signed out.
        try {
            // Base tables only: since 0.40 the `rebase` compatibility schema
            // holds a VIEW named refresh_tokens over `corabase.refresh_tokens`, and
            // reading it as a table to reconcile tried ALTER TABLE on a view
            // and warned on every boot of every moved database.
            const rtTables = await db.execute(sql`
                SELECT table_schema, table_name
                FROM information_schema.tables
                WHERE table_name = 'refresh_tokens'
                  AND table_type = 'BASE TABLE'
            `);
            const found = (rtTables.rows as { table_schema: string; table_name: string }[]);
            logger.debug(`🔍 refresh_tokens reconcile: found ${found.length} table(s): ${found.map(r => `"${r.table_schema}"."${r.table_name}"`).join(", ") || "(none)"}`);
            // What each of those tables already has, read once, so a table that
            // is already session-scoped gets no statement at all. Each step
            // below used to run on every boot: six `ADD COLUMN IF NOT EXISTS`,
            // two `SET DEFAULT`, two `SET NOT NULL` and a `DROP CONSTRAINT IF
            // EXISTS` — eleven waits for the ACCESS EXCLUSIVE lock on the table
            // every token refresh writes — and two `UPDATE … WHERE … IS NULL`
            // back-fills that scan the whole table, since nothing indexes them.
            const rtSchemas = found.map(r => r.table_schema);
            const rtColumnRows = rtSchemas.length === 0 ? [] : (await db.execute(sql.raw(
                "SELECT table_schema, column_name, is_nullable, column_default FROM information_schema.columns " +
                `WHERE table_name = 'refresh_tokens' AND table_schema IN (${rtSchemas.map(literal).join(", ")})`
            ))).rows as { table_schema: string; column_name: string; is_nullable: "YES" | "NO"; column_default: string | null }[];
            const rtDeviceConstraint = new Set(rtSchemas.length === 0 ? [] : ((await db.execute(sql.raw(
                "SELECT n.nspname AS schema FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid " +
                "JOIN pg_namespace n ON n.oid = t.relnamespace " +
                "WHERE t.relname = 'refresh_tokens' AND c.conname = 'unique_device_session' " +
                `AND n.nspname IN (${rtSchemas.map(literal).join(", ")})`
            ))).rows as { schema: string }[]).map(row => row.schema));
            const rtIndexNames = await readIndexNames(db, rtSchemas);
            for (const { table_schema } of found) {
                const qualified = `"${table_schema}"."refresh_tokens"`;
                const columns = new Map(rtColumnRows.filter(row => row.table_schema === table_schema).map(row => [row.column_name, row]));
                /** Missing, or present and nullable: a column the back-fill and SET NOT NULL still have to reach. */
                const nullable = (column: string) => columns.get(column)?.is_nullable !== "NO";
                const addColumn = async (column: string, statement: ReturnType<typeof sql>) => {
                    if (!columns.has(column)) await db.execute(statement);
                };
                try {
                    // Added nullable, then back-filled, then constrained: adding
                    // `session_id NOT NULL DEFAULT gen_random_uuid()` in one step
                    // would stamp every existing row with the SAME uuid on some
                    // Postgres versions, silently merging every live session into
                    // one that a single logout would then wipe.
                    await addColumn("session_id", sql`ALTER TABLE ${sql.raw(qualified)} ADD COLUMN IF NOT EXISTS session_id TEXT`);
                    await addColumn("revoked", sql`ALTER TABLE ${sql.raw(qualified)} ADD COLUMN IF NOT EXISTS revoked BOOLEAN DEFAULT FALSE NOT NULL`);
                    await addColumn("rotated_at", sql`ALTER TABLE ${sql.raw(qualified)} ADD COLUMN IF NOT EXISTS rotated_at TIMESTAMP WITH TIME ZONE`);
                    await addColumn("session_started_at", sql`ALTER TABLE ${sql.raw(qualified)} ADD COLUMN IF NOT EXISTS session_started_at TIMESTAMP WITH TIME ZONE`);
                    // Nullable with no default and no back-fill: a row written
                    // before this column existed says nothing about whether a
                    // second factor was presented, and the reader treats "says
                    // nothing" as `aal1` — the restrictive answer. Stamping
                    // every existing row would be inventing evidence.
                    await addColumn("aal", sql`ALTER TABLE ${sql.raw(qualified)} ADD COLUMN IF NOT EXISTS aal TEXT`);
                    // How the sign-in happened, carried across rotations like
                    // `aal`. Nullable and not back-filled for the same reason:
                    // an older row reads as a password sign-in, which is what
                    // every refresh answered before the column existed.
                    await addColumn("method", sql`ALTER TABLE ${sql.raw(qualified)} ADD COLUMN IF NOT EXISTS method TEXT`);

                    // One session per pre-existing row: under the old model a row
                    // WAS a device session, and there is no record of which rows
                    // descended from the same sign-in. A NOT NULL column holds no
                    // NULL to back-fill.
                    if (nullable("session_id")) {
                        await db.execute(sql`
                            UPDATE ${sql.raw(qualified)}
                            SET session_id = gen_random_uuid()::text
                            WHERE session_id IS NULL
                        `);
                    }
                    if (nullable("session_started_at")) {
                        await db.execute(sql`
                            UPDATE ${sql.raw(qualified)}
                            SET session_started_at = COALESCE(created_at, NOW())
                            WHERE session_started_at IS NULL
                        `);
                    }
                    if (!sameDefault(columns.get("session_id")?.column_default ?? null, "gen_random_uuid()::text")) {
                        await db.execute(sql`ALTER TABLE ${sql.raw(qualified)} ALTER COLUMN session_id SET DEFAULT gen_random_uuid()::text`);
                    }
                    if (!sameDefault(columns.get("session_started_at")?.column_default ?? null, "now()")) {
                        await db.execute(sql`ALTER TABLE ${sql.raw(qualified)} ALTER COLUMN session_started_at SET DEFAULT NOW()`);
                    }
                    // SET NOT NULL only once the back-fill above has definitely
                    // run; on a table that somehow still holds a NULL this throws
                    // and is caught below rather than failing the boot.
                    if (nullable("session_id")) {
                        await db.execute(sql`ALTER TABLE ${sql.raw(qualified)} ALTER COLUMN session_id SET NOT NULL`);
                    }
                    if (nullable("session_started_at")) {
                        await db.execute(sql`ALTER TABLE ${sql.raw(qualified)} ALTER COLUMN session_started_at SET NOT NULL`);
                    }

                    if (!rtIndexNames.has(`${table_schema}.idx_refresh_tokens_session`)) {
                        await db.execute(sql`
                            CREATE INDEX IF NOT EXISTS idx_refresh_tokens_session
                            ON ${sql.raw(qualified)}(session_id)
                        `);
                    }

                    // The device-session constraint is now actively harmful: two
                    // live tokens of one session (a rotation in flight) share a
                    // uid, and usually a user agent and IP too.
                    if (rtDeviceConstraint.has(table_schema)) {
                        await db.execute(sql`ALTER TABLE ${sql.raw(qualified)} DROP CONSTRAINT IF EXISTS unique_device_session`);
                    }
                    logger.debug(`✅ refresh_tokens reconciled for session-scoped rotation: ${qualified}`);
                } catch (perTableError: unknown) {
                    logger.warn(`⚠️  refresh_tokens reconcile failed for ${qualified}: ${perTableError instanceof Error ? perTableError.message : String(perTableError)}`);
                }
            }
        } catch (migrationError: unknown) {
            logger.warn(`⚠️  refresh_tokens session migration skipped: ${migrationError instanceof Error ? migrationError.message : String(migrationError)}`);
        }

        // ── Migration: Copy roles from legacy junction table to inline column ──
        // If the old corabase.user_roles and corabase.roles tables exist, migrate
        // the data into the new TEXT[] column then drop the legacy tables.
        try {
            const legacyCheck = await db.execute(sql`
                SELECT EXISTS (
                    SELECT 1 FROM information_schema.tables
                    WHERE table_schema = ${CORABASE_TABLE_SCHEMA} AND table_name = 'user_roles'
                ) AS has_user_roles
            `);
            const hasLegacyTables = (legacyCheck.rows[0] as { has_user_roles: boolean }).has_user_roles;

            if (hasLegacyTables) {
                logger.info("🔄 Migrating roles from legacy user_roles table...");
                // Update users' roles column from the junction table
                await db.execute(sql`
                    UPDATE ${sql.raw(usersTableName)} u
                    SET roles = COALESCE((
                        SELECT array_agg(ur.role_id)
                        FROM "corabase"."user_roles" ur
                        WHERE ur.user_id = u.id
                    ), '{}')
                    WHERE u.roles = '{}' OR u.roles IS NULL
                `);

                // Drop legacy tables (junction first due to FK)
                await db.execute(sql`DROP TABLE IF EXISTS "corabase"."user_roles" CASCADE`);
                await db.execute(sql`DROP TABLE IF EXISTS "corabase"."roles" CASCADE`);
                logger.info("✅ Legacy roles tables migrated and dropped");
            }
        } catch (migrationError: unknown) {
            // Non-fatal: log and continue — the column exists and will work
            logger.warn(`⚠️  Legacy roles migration skipped: ${migrationError instanceof Error ? migrationError.message : String(migrationError)}`);
        }

        // ── MFA tables ──────────────────────────────────────────────────────
        const mfaFactorsTableName = `"${authSchema}"."mfa_factors"`;
        const mfaChallengesTableName = `"${authSchema}"."mfa_challenges"`;
        const recoveryCodesTableName = `"${authSchema}"."recovery_codes"`;

        // Create mfa_factors table
        await db.execute(sql`
            CREATE TABLE IF NOT EXISTS ${sql.raw(mfaFactorsTableName)} (
                id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
                uid ${sql.raw(userIdType)} NOT NULL REFERENCES ${sql.raw(usersTableName)}(id) ON DELETE CASCADE,
                factor_type TEXT NOT NULL DEFAULT 'totp',
                secret_encrypted TEXT NOT NULL,
                friendly_name TEXT,
                verified BOOLEAN DEFAULT FALSE,
                last_used_counter BIGINT,
                created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
                updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
            )
        `);

        // Create indexes on mfa_factors
        await ensureIndex(authSchema, "idx_mfa_factors_user", sql`
            CREATE INDEX IF NOT EXISTS idx_mfa_factors_user
            ON ${sql.raw(mfaFactorsTableName)}(uid)
        `);

        // Create mfa_challenges table
        await db.execute(sql`
            CREATE TABLE IF NOT EXISTS ${sql.raw(mfaChallengesTableName)} (
                id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
                factor_id TEXT NOT NULL REFERENCES ${sql.raw(mfaFactorsTableName)}(id) ON DELETE CASCADE,
                created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
                verified_at TIMESTAMP WITH TIME ZONE,
                ip_address TEXT,
                attempts INTEGER NOT NULL DEFAULT 0,
                expires_at TIMESTAMP WITH TIME ZONE NOT NULL
            )
        `);

        // Create indexes on mfa_challenges
        await ensureIndex(authSchema, "idx_mfa_challenges_factor", sql`
            CREATE INDEX IF NOT EXISTS idx_mfa_challenges_factor
            ON ${sql.raw(mfaChallengesTableName)}(factor_id)
        `);

        // ── Migration: replay and brute-force state on the MFA tables ───────
        // Both are additive and nullable-or-defaulted, so a runtime that
        // predates them reads the tables unchanged. `last_used_counter` records
        // the TOTP step a factor has already spent (RFC 6238 §5.2); `attempts`
        // bounds how many guesses one challenge will take before it is dead.
        // Without them the code paths degrade to "no replay protection, rate
        // limiters only" rather than failing, which is why this is a warn.
        // Read first, like the columns above: each was an ACCESS EXCLUSIVE wait
        // on every boot.
        try {
            const mfaColumns = new Set(((await db.execute(sql`
                SELECT table_name || '.' || column_name AS key
                FROM information_schema.columns
                WHERE table_schema = ${authSchema}
                  AND table_name IN ('mfa_factors', 'mfa_challenges')
                  AND column_name IN ('last_used_counter', 'attempts')
            `)).rows as { key: string }[]).map(row => row.key));
            if (!mfaColumns.has("mfa_factors.last_used_counter")) {
                await db.execute(sql`ALTER TABLE ${sql.raw(mfaFactorsTableName)} ADD COLUMN IF NOT EXISTS last_used_counter BIGINT`);
            }
            if (!mfaColumns.has("mfa_challenges.attempts")) {
                await db.execute(sql`ALTER TABLE ${sql.raw(mfaChallengesTableName)} ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0`);
            }
        } catch (mfaMigrationError: unknown) {
            logger.warn(`⚠️  MFA hardening columns skipped: ${mfaMigrationError instanceof Error ? mfaMigrationError.message : String(mfaMigrationError)}`);
        }

        // Create recovery_codes table
        await db.execute(sql`
            CREATE TABLE IF NOT EXISTS ${sql.raw(recoveryCodesTableName)} (
                id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
                uid ${sql.raw(userIdType)} NOT NULL REFERENCES ${sql.raw(usersTableName)}(id) ON DELETE CASCADE,
                code_hash TEXT NOT NULL,
                used_at TIMESTAMP WITH TIME ZONE,
                created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
            )
        `);

        // Create indexes on recovery_codes
        await ensureIndex(authSchema, "idx_recovery_codes_user", sql`
            CREATE INDEX IF NOT EXISTS idx_recovery_codes_user
            ON ${sql.raw(recoveryCodesTableName)}(uid)
        `);

        // ── Migration: clear stale FORCE ROW LEVEL SECURITY (older RLS model) ──
        // The current model never emits FORCE: privileged auth writes run as
        // the table owner and rely on the owner bypassing plain ENABLE RLS
        // (see generate-postgres-ddl-logic). A table still carrying FORCE from
        // an older framework era binds the owner too, so the first user
        // registration after an upgrade fails with SQLSTATE 42501. Reconcile
        // on boot; only tables actually flagged get the ALTER (and its lock).
        try {
            // Every table this function creates, not a subset. `magic_link_tokens`
            // and `schema_meta` were missing here while their six siblings were
            // listed — so on a database carrying FORCE from the older RLS model,
            // magic-link sign-in kept failing 42501 after the upgrade that was
            // supposed to fix exactly that, and only for the one auth method.
            const authTablePairs: [string, string][] = [
                [usersSchema, resolvedTable],
                [authSchema, "user_identities"],
                [authSchema, "refresh_tokens"],
                [authSchema, "password_reset_tokens"],
                [authSchema, "magic_link_tokens"],
                [authSchema, "app_config"],
                [authSchema, "mfa_factors"],
                [authSchema, "mfa_challenges"],
                [authSchema, "recovery_codes"],
                [authSchema, "schema_meta"]
            ];
            // One catalogue read for all of them, not one per table.
            const forced = new Set(((await db.execute(sql.raw(
                "SELECT n.nspname AS schema, c.relname AS name FROM pg_class c " +
                "JOIN pg_namespace n ON n.oid = c.relnamespace " +
                "WHERE c.relforcerowsecurity AND (n.nspname, c.relname) IN (" +
                authTablePairs.map(([schemaName, tableName]) => `(${literal(schemaName)}, ${literal(tableName)})`).join(", ") +
                ")"
            ))).rows as { schema: string; name: string }[]).map(row => `${row.schema}.${row.name}`));
            for (const [schemaName, tableName] of authTablePairs) {
                if (forced.has(`${schemaName}.${tableName}`)) {
                    await db.execute(sql`
                        ALTER TABLE ${sql.raw(`"${schemaName}"."${tableName}"`)}
                        NO FORCE ROW LEVEL SECURITY
                    `);
                    logger.warn(
                        `🔧 Cleared stale FORCE ROW LEVEL SECURITY on "${schemaName}"."${tableName}" ` +
                        "(legacy RLS model — it binds the owner connection and breaks privileged auth writes)"
                    );
                }
            }
        } catch (rlsReconcileError: unknown) {
            // Non-fatal: the connection may lack ownership on a pre-provisioned
            // table; registration will still fail loudly (42501) if FORCE remains.
            logger.warn(
                `⚠️  Could not reconcile FORCE ROW LEVEL SECURITY on auth tables: ` +
                `${rlsReconcileError instanceof Error ? rlsReconcileError.message : String(rlsReconcileError)}`
            );
        }

        // Stamped last of the MIGRATIONS, so a boot that died partway through
        // the ones above leaves the older stamp in place and the next boot runs
        // them again.
        await stampAuthSchemaVersion(db, authSchema);

        // ── Keep the end-user role out of auth's tables ─────────────────────
        // These carry session token hashes, TOTP secrets and recovery codes, and
        // none of them has RLS — they are not collections, so nothing ever
        // compiled a policy for them. Meanwhile the role provisioning grants
        // `cora_user` DML on every table in this schema, and its
        // ALTER DEFAULT PRIVILEGES reaches the ones created right here, after it
        // ran. So the grant has to come back off; see `revokeInternalTableSql`
        // for why a revoke rather than an empty RLS policy set.
        //
        // After the stamp deliberately: `schema_meta` is created BY the stamp,
        // so revoking first would leave the one table holding this database's
        // schema version writable by every signed-in user until the next boot.
        // Nothing below re-runs the migrations, so the stamp's guarantee holds.
        //
        // Only the tables the user role still holds a privilege on — one read
        // instead of a `REVOKE` per name, each rewriting the table's catalogue
        // row on every boot. A read that fails sweeps every name, as before.
        const stillGranted = await internalTablesGrantedToUserRole(runRaw, authSchema).catch(() => undefined);
        if (stillGranted === undefined || stillGranted.length > 0) {
            await revokeInternalTableAccess(
                async (text) => { await db.execute(sql.raw(text)); },
                authSchema,
                {
                    tables: stillGranted,
                    onError: (table, err) => logger.warn(
                        `🔐 Could not revoke authenticated-role access to "${authSchema}"."${table}": ` +
                        (err instanceof Error ? err.message : String(err))
                    )
                }
            );
        }

        logger.debug("✅ Auth tables ready");
    } catch (error) {
        // The one failure that must not be survived. Continuing here is what
        // produced a server that answered /health with 200 while every login
        // returned 500 — the incompatibility is total, so crashing is the
        // kinder outcome: an orchestrator will not route traffic to a pod that
        // never came up.
        if (error instanceof AuthSchemaVersionError) throw error;
        logger.error("❌ Failed to create auth tables", { error });
        logger.warn("⚠️ Continuing without creating auth tables.");
    } finally {
        await restoreCompatViews?.().catch((err: unknown) => logger.warn(
            `⚠️ Could not put back the "rebase" compatibility views after the auth migrations: ` +
            `${err instanceof Error ? err.message : String(err)}. Until they are, a process of the previous release cannot reach ` +
            "those tables by their old names; this release is unaffected."
        ));
    }
}

