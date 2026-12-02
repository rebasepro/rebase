import { sql } from "drizzle-orm";
import { NodePgDatabase } from "drizzle-orm/node-postgres";

/**
 * The database the history table is reached through. Only `execute` and
 * `transaction` are used, so any schema the connection was opened with will do.
 */
export type HistoryDb = NodePgDatabase<Record<string, unknown>>;
import { logger } from "@corabase/server";
import { grantExecuteToRequestRolesSql, revokeInternalTableSql, sqlRows } from "@corabase/common";
import type { DeferredIndexBuild } from "../schema/plan/diff-plan";
import { BOOT_LOCK_RETRY_BUDGET_MS, isLockTimeout, resolveBootLockOptions, sleep, type BootLockOptions } from "../schema/boot-ddl";

/** How a history entry gets written from inside the write it records. */
export const RECORD_HISTORY_FUNCTION = "cora.record_history";
/** The door for an entry that names its `format` — see {@link HistoryTableState.entryFormat}. */
const RECORD_HISTORY_SIGNATURE = `${RECORD_HISTORY_FUNCTION}(text, text, text, text[], jsonb, jsonb, text, smallint)`;
/**
 * The door before entries had a `format`. Still created where the column could
 * not be added, and left in place everywhere: an instance of the previous
 * version, mid rolling deploy, still calls it, and its entries are the whole
 * row — which is what the column's default, `1`, says.
 */
const LEGACY_RECORD_HISTORY_SIGNATURE = `${RECORD_HISTORY_FUNCTION}(text, text, text, text[], jsonb, jsonb, text)`;

/** What {@link ensureHistoryTableExists} left in place, for `HistoryService`. */
export interface HistoryTableState {
    /**
     * {@link RECORD_HISTORY_FUNCTION} exists, so an entry inside a write goes
     * on that write's transaction. Without it, entries go through the pool and
     * commit on their own.
     */
    inTransaction: boolean;
    /**
     * What new entries are stored as. `2` — an update keeps the previous values
     * of its changed fields only (`EntityHistoryEntry.format`) — once the table
     * has its `format` column; `1`, the whole previous row, where the column
     * could not be added this boot.
     */
    entryFormat: 1 | 2;
}

/** A row's entries, newest first: the history list, the inline prune, and — by its prefix — every per-row lookup. */
const HISTORY_TIME_INDEX = "idx_history_time";
/** Entries by age alone, for the retention sweep (`HistoryService.pruneExpired`). */
export const HISTORY_SWEEP_INDEX = "idx_history_updated_at";
/**
 * `(table_name, entity_id)`: a strict prefix of {@link HISTORY_TIME_INDEX},
 * so it answered nothing the other could not, and every recorded change paid
 * for a third btree. Dropped at boot where it exists.
 */
const REDUNDANT_ENTITY_INDEX = "idx_history_entity";

/**
 * The `updated_at` a new history entry of one row is stamped with, as SQL over
 * the row's table-name and id expressions: `clock_timestamp()` — the moment it
 * is written, not the transaction's start that `NOW()` would give — and never
 * at or before the row's latest entry (that entry plus one microsecond).
 *
 * The history list orders a row's entries by `updated_at` alone, so the
 * stamp has to be strictly increasing per row: entries one transaction
 * records (a `_batch` that creates a row, then updates it) fall in the same
 * clock tick on a coarse clock — PGlite's is milliseconds — and the list put
 * them in whatever order the scan met them. The order lives in the stored
 * value, so it survives a dump and restore.
 *
 * One lookup per entry, on `(table_name, entity_id, updated_at DESC)` — the
 * per-row index the table already has. Writers of one row are serialized by
 * that row's own lock (an update or delete holds it until commit, and a
 * create's row is invisible until then), and each statement reads the
 * entries committed before it, so the previous writer's entry is seen.
 *
 * @internal
 */
export function historyStampSql(tableName: string, entityId: string): string {
    return "GREATEST(clock_timestamp(), (SELECT h.updated_at + interval '1 microsecond' FROM corabase.entity_history h " +
        `WHERE h.table_name = ${tableName} AND h.entity_id = ${entityId} ORDER BY h.updated_at DESC LIMIT 1))`;
}

/**
 * Auto-create the row history table if it doesn't exist.
 * This runs on startup when history is enabled, following the same
 * pattern as `ensureAuthTablesExist`.
 *
 * Resolves to what the history service may rely on: see {@link HistoryTableState}.
 */
export async function ensureHistoryTableExists(db: HistoryDb, options: BootLockOptions = {}): Promise<HistoryTableState> {
    logger.debug("🔍 Checking row history table...");
    let entryFormat: 1 | 2;

    try {
        // The table's schema, and the function schema `cora.record_history`
        // lives in (idempotent — both may already exist from auth init).
        await db.execute(sql`CREATE SCHEMA IF NOT EXISTS corabase`);
        await db.execute(sql`CREATE SCHEMA IF NOT EXISTS cora`);

        await db.execute(sql`
            CREATE TABLE IF NOT EXISTS corabase.entity_history (
                id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
                table_name TEXT NOT NULL,
                entity_id TEXT NOT NULL,
                action TEXT NOT NULL,
                changed_fields TEXT[],
                "values" JSONB,
                previous_values JSONB,
                updated_by TEXT,
                updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                format SMALLINT NOT NULL DEFAULT 1
            )
        `);
        // A table from before 0.24 gains the column once. A constant default
        // makes it a catalogue change, but `ALTER TABLE` still needs the
        // table's lock for an instant, so it waits within the boot's budget —
        // and a table held throughout keeps writing whole rows until the next
        // boot adds it.
        entryFormat = await formatColumnExists(db) || await underLockBudget(db, ADD_FORMAT_COLUMN, options) ? 2 : 1;
        if (entryFormat === 1) {
            logger.warn(
                "⚠️ corabase.entity_history could not gain its `format` column this boot: another session held the " +
                "table for the whole lock budget. History entries keep storing the whole previous row until a boot adds it."
            );
        }

        // One index serves every per-row read and prune: its prefix is the
        // `(table_name, entity_id)` lookup. The time-only one the retention
        // sweep reads is built in the background — see `ensureHistoryIndexes`.
        await db.execute(sql.raw(`
            CREATE INDEX IF NOT EXISTS ${HISTORY_TIME_INDEX}
            ON corabase.entity_history(table_name, entity_id, updated_at DESC)
        `));

        // Every previous value of every audited row, in one table with no RLS
        // and no tenant scoping — so a readable copy defeats the row policies on
        // the tables it shadows. The driver's schema-wide grant reaches it
        // (created here, after that grant ran), so take it back.
        await db.execute(sql.raw(revokeInternalTableSql("corabase", "entity_history")));

        logger.debug("✅ Entity history table ready");
    } catch (error) {
        logger.error("❌ Failed to create row history table", { error: error });
        logger.warn("⚠️ Continuing without creating history table.");
        return { inTransaction: false, entryFormat: 1 };
    }

    // The entry is stamped by `historyStampSql`: the moment it is written, and
    // never at or before the row's latest entry — see there.
    //
    // The entry has to commit with the row it describes, so it is written on
    // the write's transaction — which runs as the request role, revoked from
    // this table just above. A `SECURITY DEFINER` function is the one door:
    // it inserts exactly an entry, with the owner's rights, for that single
    // statement, and only the request role may call it. The same reasoning,
    // at more length, is on `cora.enqueue_job` in the job store.
    const signature = entryFormat === 2 ? RECORD_HISTORY_SIGNATURE : LEGACY_RECORD_HISTORY_SIGNATURE;
    try {
        await db.execute(sql.raw(entryFormat === 2
            ? `
            CREATE OR REPLACE FUNCTION ${RECORD_HISTORY_FUNCTION}(
                p_table_name text, p_entity_id text, p_action text, p_changed_fields text[],
                p_values jsonb, p_previous_values jsonb, p_updated_by text, p_format smallint
            ) RETURNS void
            LANGUAGE sql
            SECURITY DEFINER
            SET search_path = pg_catalog, pg_temp
            AS $fn$
                INSERT INTO corabase.entity_history
                    (table_name, entity_id, action, changed_fields, "values", previous_values, updated_by, format, updated_at)
                VALUES (p_table_name, p_entity_id, p_action, p_changed_fields, p_values, p_previous_values, p_updated_by, p_format, ${historyStampSql("p_table_name", "p_entity_id")})
            $fn$
        `
            : `
            CREATE OR REPLACE FUNCTION ${RECORD_HISTORY_FUNCTION}(
                p_table_name text, p_entity_id text, p_action text, p_changed_fields text[],
                p_values jsonb, p_previous_values jsonb, p_updated_by text
            ) RETURNS void
            LANGUAGE sql
            SECURITY DEFINER
            SET search_path = pg_catalog, pg_temp
            AS $fn$
                INSERT INTO corabase.entity_history
                    (table_name, entity_id, action, changed_fields, "values", previous_values, updated_by, updated_at)
                VALUES (p_table_name, p_entity_id, p_action, p_changed_fields, p_values, p_previous_values, p_updated_by, ${historyStampSql("p_table_name", "p_entity_id")})
            $fn$
        `));
        await db.execute(sql.raw(`REVOKE ALL ON FUNCTION ${signature} FROM PUBLIC`));
        await db.execute(sql.raw(grantExecuteToRequestRolesSql(signature)));
        return { inTransaction: true, entryFormat };
    } catch (error) {
        logger.warn(
            `⚠️ ${RECORD_HISTORY_FUNCTION} could not be created, so a history entry commits on its own: ` +
            "it survives a write that rolls back.",
            { error }
        );
        return { inTransaction: false, entryFormat };
    }
}

/**
 * What an earlier boot left in place, read without changing anything — for a
 * driver opened without provisioning. Entries go on the write's transaction
 * when the function for the table's entry format is there, and the format is
 * `2` when the table has its `format` column. `tableExists` is false on a
 * database no boot with history has provisioned.
 */
export async function readHistoryTableState(db: HistoryDb): Promise<HistoryTableState & { tableExists: boolean }> {
    const entryFormat: 1 | 2 = await formatColumnExists(db) ? 2 : 1;
    const signature = entryFormat === 2 ? RECORD_HISTORY_SIGNATURE : LEGACY_RECORD_HISTORY_SIGNATURE;
    const rows = sqlRows<{ table: boolean; fn: boolean }>(await db.execute(sql`
        SELECT to_regclass('corabase.entity_history') IS NOT NULL AS "table",
               to_regprocedure(${signature}) IS NOT NULL AS fn
    `));
    return { inTransaction: rows[0]?.fn === true, entryFormat, tableExists: rows[0]?.table === true };
}

/**
 * Why history cannot be recorded on a database {@link readHistoryTableState}
 * read, or `undefined` when it can. `requireTransaction` also counts a
 * missing {@link RECORD_HISTORY_FUNCTION}: without it an entry would commit on
 * its own instead of with its row.
 */
export function historyUnavailableReason(
    state: HistoryTableState & { tableExists: boolean },
    options: { requireTransaction: boolean }
): string | undefined {
    if (!state.tableExists) return "the corabase.entity_history table";
    if (options.requireTransaction && !state.inTransaction) return `the ${RECORD_HISTORY_FUNCTION} function`;
    return undefined;
}

const ADD_FORMAT_COLUMN = "ALTER TABLE corabase.entity_history ADD COLUMN IF NOT EXISTS format SMALLINT NOT NULL DEFAULT 1";

/** Whether `corabase.entity_history` has its `format` column — a catalogue read, no lock. */
async function formatColumnExists(db: HistoryDb): Promise<boolean> {
    const rows = sqlRows<{ present: boolean }>(await db.execute(sql`
        SELECT EXISTS (
            SELECT 1 FROM pg_attribute
            WHERE attrelid = to_regclass('corabase.entity_history') AND attname = 'format' AND NOT attisdropped
        ) AS present
    `));
    return rows[0]?.present === true;
}

/**
 * Bring the history table's indexes to what its reads need, and say which one
 * is left to build in the background.
 *
 * - `idx_history_entity` is dropped: `idx_history_time` leads with the same two
 *   columns, so it served nothing the other does not, and cost a btree insert
 *   per recorded change. A `DROP INDEX` takes the table's `ACCESS EXCLUSIVE`
 *   lock for an instant, so it runs under the boot's lock budget — one second
 *   per attempt, a few attempts — and a table something holds the whole time
 *   keeps the index until the next boot. Only once `idx_history_time` is there
 *   and valid, so a per-row lookup never loses its index.
 * - `idx_history_updated_at`, which the retention sweep reads, is returned for
 *   `buildDeferredIndexes`: on a table that already holds years of history the
 *   build takes seconds to minutes, so it is built `CONCURRENTLY` after the boot,
 *   blocking no read or write. Nothing is returned when it is already valid.
 *
 * Never throws: an index that cannot be dropped or read about is logged, and
 * the next boot asks again.
 */
export async function ensureHistoryIndexes(db: HistoryDb, options: BootLockOptions = {}): Promise<DeferredIndexBuild[]> {
    let states: Map<string, boolean>;
    try {
        states = await readHistoryIndexStates(db);
    } catch (error) {
        logger.warn("⚠️ Could not read the row history table's indexes; leaving them as they are this boot.", { error });
        return [];
    }

    if (states.has(REDUNDANT_ENTITY_INDEX) && states.get(HISTORY_TIME_INDEX) === true) {
        if (await underLockBudget(db, `DROP INDEX IF EXISTS corabase.${REDUNDANT_ENTITY_INDEX}`, options)) {
            logger.info(`[history] Dropped corabase.${REDUNDANT_ENTITY_INDEX}: corabase.${HISTORY_TIME_INDEX} serves every read it did.`);
        } else {
            logger.warn(
                `⚠️ corabase.${REDUNDANT_ENTITY_INDEX} was not dropped this boot: another session held corabase.entity_history ` +
                "for the whole lock budget. It only costs a little on each recorded change; the next boot tries again."
            );
        }
    }

    if (states.get(HISTORY_SWEEP_INDEX) === true) return [];
    return [{
        schema: "corabase",
        table: "entity_history",
        indexName: HISTORY_SWEEP_INDEX,
        sql: `CREATE INDEX CONCURRENTLY IF NOT EXISTS "${HISTORY_SWEEP_INDEX}" ON "corabase"."entity_history" (updated_at);`,
        invalid: states.get(HISTORY_SWEEP_INDEX) === false
    }];
}

/** Each history index that exists, and whether it is valid (a cancelled concurrent build leaves an invalid one). */
async function readHistoryIndexStates(db: HistoryDb): Promise<Map<string, boolean>> {
    const rows = sqlRows<{ name: string; valid: boolean }>(await db.execute(sql`
        SELECT c.relname AS name, i.indisvalid AS valid
        FROM pg_index i
        JOIN pg_class c ON c.oid = i.indexrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'corabase'
          AND c.relname IN (${REDUNDANT_ENTITY_INDEX}, ${HISTORY_TIME_INDEX}, ${HISTORY_SWEEP_INDEX})
    `));
    return new Map(rows.map(row => [row.name, row.valid === true]));
}

/**
 * Run one DDL statement that needs the history table's lock, waiting for it at
 * most `lockTimeoutMs` per attempt within the boot's retry budget — so live
 * queries on the table never queue behind the boot for longer than that.
 * `true` when it ran; `false` when something held the table throughout.
 * Any other failure is thrown.
 */
async function underLockBudget(db: HistoryDb, statement: string, options: BootLockOptions): Promise<boolean> {
    const lock = resolveBootLockOptions(options);
    const deadline = Date.now() + (options.retryBudgetMs ?? BOOT_LOCK_RETRY_BUDGET_MS);
    for (let round = 1; ; round++) {
        try {
            await db.transaction(async tx => {
                await tx.execute(sql.raw(`SET LOCAL lock_timeout = '${Math.max(1, Math.round(lock.lockTimeoutMs))}ms'`));
                await tx.execute(sql.raw(statement));
            });
            return true;
        } catch (error) {
            if (!isLockTimeout(error)) throw error;
            if (round >= lock.attempts || Date.now() >= deadline) return false;
            await sleep(Math.min(lock.backoffMs(round), Math.max(0, deadline - Date.now())));
        }
    }
}
