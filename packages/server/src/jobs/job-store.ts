import type { DataDriver } from "@corabase/types";
import { frameworkTableSchema, isSQLAdmin } from "@corabase/types";
import { grantExecuteToRequestRolesSql, revokeInternalTableSql, sqlRows, firstSqlRow } from "@corabase/common";
import { logger } from "../utils/logger.js";
import { createDdlBootstrapper, hasInCauseChain, provisioningExec, type SqlExec } from "../boot/ddl-bootstrap.js";
import { currentAmbientTransaction } from "../db/ambient-transaction.js";
import type { JobRecord } from "./types.js";

/**
 * The queue's storage, as SQL against `corabase.jobs`.
 *
 * Split from the worker for the same reason `cron-store` is split from
 * `cron-scheduler`: the interesting parts here are three statements that have
 * to be exactly right under concurrency, and they are much easier to reason
 * about — and to test — away from a polling loop.
 */

const table = (): string => `${frameworkTableSchema()}.jobs`;

/** How long finished jobs are kept before the retention sweep removes them. */
const SUCCEEDED_RETENTION_DAYS = 3;
/**
 * Failures outlive successes by a lot. A dead-lettered job is evidence, and the
 * person who needs it is usually looking on Monday for something that happened
 * on Friday night.
 */
const FAILED_RETENTION_DAYS = 30;

/**
 * Rows one retention statement deletes. A sweep repeats it until a batch
 * comes back short, so a backlog — the first sweep on a table a long-lived
 * pod let grow to millions of rows — is many short transactions rather than
 * one that holds locks and writes a burst of WAL for seconds.
 */
const RETENTION_BATCH = 5_000;

/** A row as Postgres returns it. */
interface JobRow {
    id: string;
    task: string;
    payload: unknown;
    status: string;
    run_at: string;
    attempts: number;
    max_attempts: number;
    last_error: string | null;
    created_at: string;
    updated_at: string;
}

function toRecord(row: JobRow): JobRecord {
    return {
        id: row.id,
        task: row.task,
        payload: row.payload,
        status: row.status as JobRecord["status"],
        runAt: new Date(row.run_at).toISOString(),
        attempts: Number(row.attempts),
        maxAttempts: Number(row.max_attempts),
        lastError: row.last_error,
        createdAt: new Date(row.created_at).toISOString(),
        updatedAt: new Date(row.updated_at).toISOString()
    };
}

/** Same rule as `cron-store`: match the SQLSTATE, never the message. */
function isUniqueViolation(err: unknown): boolean {
    return hasInCauseChain(err, (e) => e.code === "23505");
}

/**
 * How a job gets into `corabase.jobs` from inside somebody else's transaction.
 *
 * An enqueue from a collection callback has to ride the write's transaction —
 * committed with it, discarded with it, invisible to workers until then — and
 * that transaction runs as the request's restricted role, which has no access
 * to `corabase.jobs` at all (see the revoke in `ensureTable`). This function is
 * the one door: `SECURITY DEFINER`, so the insert runs with the owner's rights
 * for that one statement and the transaction's role never changes. Switching
 * the role for the insert instead would elevate the whole connection for as
 * long as the insert took, and a callback's un-awaited statement would run
 * in that window as the owner.
 *
 * The door is narrow on purpose. It takes the five columns an enqueue sets and
 * nothing else, so it cannot claim, complete or rewrite a job — and only the
 * request role is granted it, not PUBLIC. That role runs statements the server
 * writes; nobody outside gets SQL as it.
 *
 * `ON CONFLICT DO NOTHING` rather than a caught unique violation: an error
 * inside a transaction aborts the whole transaction, so an idempotency clash
 * would have failed the customer's write. A clash returns no row, hence NULL.
 */
const ENQUEUE_FUNCTION = "cora.enqueue_job";
const ENQUEUE_SIGNATURE = `${ENQUEUE_FUNCTION}(text, jsonb, timestamptz, integer, text)`;

/**
 * The `NOTIFY` channel an insert announces itself on, with the job's `run_at`
 * in epoch milliseconds as the payload. Workers listening on it are woken
 * instead of polling; Postgres delivers it when the insert commits, and not at
 * all if it rolls back.
 */
export const JOBS_NOTIFY_CHANNEL = "cora_jobs";

/**
 * The channel before the rename to Corabase. An insert is announced on both,
 * and the driver listens on both, so workers of 0.41 and earlier and of this
 * version wake for each other's jobs during a rolling deploy.
 */
export const LEGACY_JOBS_NOTIFY_CHANNEL = "rebase_jobs";

/** `run_at` as the notification's payload: epoch milliseconds, as text. */
const NOTIFY_PAYLOAD = (runAt: string) => `(extract(epoch FROM ${runAt}) * 1000)::bigint::text`;

/**
 * Which claim an outcome belongs to: the worker holding the job, and the
 * attempt that claim spent.
 *
 * The visibility timeout hands a job to a second worker when the first stops
 * renewing its claim, and the first may still be running — slow, not dead. Its
 * outcome is then about an attempt the table has moved past, and writing it
 * would mark a running job `succeeded`, or send a finished one back to
 * `pending` for another run. Both writes therefore apply only while the claim
 * they name still holds the row. The attempt is part of the identity because a
 * worker's own reaper can hand a job back to the same worker in another slot.
 */
export interface JobClaim {
    workerId: string;
    attempt: number;
}

export interface JobStore {
    ensureTable(): Promise<void>;
    /** Returns the new job's id, or `null` if an idempotency key matched unfinished work. */
    insert(job: {
        task: string;
        payload: unknown;
        runAt: Date;
        maxAttempts: number;
        idempotencyKey?: string;
    }): Promise<string | null>;
    /**
     * Atomically take up to `limit` runnable jobs for this worker — only jobs
     * whose task is in `tasks`, when it is given. A worker never claims work it
     * cannot run: a claim spends an attempt, so an instance running older code
     * during a rollout would otherwise dead-letter the newer code's jobs.
     */
    claim(limit: number, workerId: string, tasks?: readonly string[]): Promise<JobRecord[]>;
    /** Mark the job `succeeded` — a no-op once `claim` no longer holds it. */
    complete(id: string, claim: JobClaim): Promise<void>;
    /**
     * Back to `pending` with a later `runAt`, or `failed` when out of attempts —
     * a no-op once `claim` no longer holds it.
     */
    fail(id: string, error: string, retryAt: Date | null, claim: JobClaim): Promise<void>;
    /**
     * Renew `claim` on a job whose handler is still running, so the visibility
     * timeout only ever reclaims a job from a worker that stopped renewing.
     * Resolves with whether the claim still held. A store without it leaves a
     * handler that outlives the timeout to be run a second time beside itself.
     */
    heartbeat?(id: string, claim: JobClaim): Promise<boolean>;
    /** Return jobs stranded by a worker that died holding them. Resolves with how many. */
    reapExpired(visibilityTimeoutMs: number): Promise<number>;
    /**
     * Call `onWake` whenever any process inserts a job, with the job's `run_at`
     * in epoch milliseconds. Resolves, once listening, with the stop; rejects
     * when this database cannot notify this process — no session connection
     * to hold a `LISTEN` on — and the worker polls instead. `onReconnect` is
     * called after a dropped connection is back: what was sent meanwhile is
     * lost. A store without it leaves the worker polling.
     */
    subscribe?(onWake: (runAtMs?: number) => void, onReconnect: () => void): Promise<() => Promise<void>>;
    /**
     * Delete finished jobs past retention — succeeded ones after
     * {@link SUCCEEDED_RETENTION_DAYS} days, failed ones after
     * {@link FAILED_RETENTION_DAYS} — in batches. Resolves with how many went.
     * The worker runs it on a timer; a store without it keeps every row.
     */
    sweepExpired?(): Promise<number>;
    fetch(id: string): Promise<JobRecord | null>;
}

/** The rows a claim's writes may touch: `$1` the job, `$2` the worker, `$3` the attempt. */
const HELD_BY_CLAIM = "id = $1 AND status = 'running' AND locked_by = $2 AND attempts = $3";

function warnStaleOutcome(id: string, claim: JobClaim, outcome: "success" | "failure"): void {
    logger.warn(
        `[jobs] Ignored the ${outcome} of attempt ${claim.attempt} of job ${id}: the job was reclaimed ` +
        "from this worker while it ran, so that attempt's outcome is no longer the job's."
    );
}

export function createJobStore(
    /** Only its SQL escape hatch is read. */
    driver: Pick<DataDriver, "admin">,
    options: {
        /**
         * Default `true`. `false` is a backend that changes nothing in its
         * database: `ensureTable` uses the queue and its enqueue function if
         * they are there, and creates, grants and revokes nothing.
         */
        provision?: boolean;
    } = {}
): JobStore | undefined {
    const admin = driver.admin;
    if (!isSQLAdmin(admin)) {
        logger.warn(
            "⚠️ [jobs] DataDriver does not support SQL admin — the durable job queue is unavailable. " +
            "Work that would have been queued runs inline instead."
        );
        return undefined;
    }

    // Two shapes of the same call: the bootstrapper's `SqlExec` takes an
    // options object, while everything below reads better with a positional
    // parameter array.
    const execRaw: SqlExec = provisioningExec(
        (sqlText, execOptions) =>
            admin.executeSql(sqlText, execOptions?.params ? { params: execOptions.params } : undefined),
        options.provision
    );
    const exec = (sqlText: string, params?: unknown[]) =>
        execRaw(sqlText, params ? { params } : undefined);

    const ddl = createDdlBootstrapper(execRaw, "jobs");

    /**
     * Whether {@link ENQUEUE_FUNCTION} exists, so an enqueue inside a write can
     * ride its transaction. Decided at boot rather than assumed: a database
     * that refused the function would otherwise fail every write whose callback
     * enqueues, where falling back to the old behaviour only loses atomicity.
     */
    let enqueueInTransaction = false;

    return {
        async ensureTable(): Promise<void> {
            await ddl.ensureObject(`Creating schema ${frameworkTableSchema()}`, `CREATE SCHEMA IF NOT EXISTS ${frameworkTableSchema()}`);
            // `cora.enqueue_job` lives beside the other SQL functions.
            await ddl.ensureObject("Creating schema cora", "CREATE SCHEMA IF NOT EXISTS cora");

            await ddl.ensureObject(`Creating ${table()}`, `
                CREATE TABLE IF NOT EXISTS ${table()} (
                    id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
                    task TEXT NOT NULL,
                    payload JSONB,
                    status TEXT NOT NULL DEFAULT 'pending',
                    run_at TIMESTAMPTZ NOT NULL DEFAULT now(),
                    attempts INTEGER NOT NULL DEFAULT 0,
                    max_attempts INTEGER NOT NULL DEFAULT 3,
                    locked_at TIMESTAMPTZ,
                    locked_by TEXT,
                    idempotency_key TEXT,
                    last_error TEXT,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
                    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
                )
            `);

            // The claim query's index. Partial, because the rows it has to find
            // fast are a shrinking minority of a table that also holds every
            // success and every dead letter.
            await ddl.ensureObject("Creating idx_jobs_runnable", `
                CREATE INDEX IF NOT EXISTS idx_jobs_runnable
                ON ${table()}(run_at, created_at)
                WHERE status = 'pending'
            `);

            // Finds jobs stranded by a dead worker.
            await ddl.ensureObject("Creating idx_jobs_running", `
                CREATE INDEX IF NOT EXISTS idx_jobs_running
                ON ${table()}(locked_at)
                WHERE status = 'running'
            `);

            // What makes `idempotencyKey` a guarantee rather than a
            // check-then-act race: two instances reacting to one event both
            // reach the INSERT, and the index decides. Partial on unfinished
            // work — see `EnqueueOptions.idempotencyKey` for why a key must be
            // reusable once its job is done.
            await ddl.ensureObject("Creating idx_jobs_idempotency", `
                CREATE UNIQUE INDEX IF NOT EXISTS idx_jobs_idempotency
                ON ${table()}(idempotency_key)
                WHERE idempotency_key IS NOT NULL AND status IN ('pending', 'running')
            `);

            // The retention sweep's index. Partial on the finished rows — the
            // only ones it deletes — so a sweep reads what it removes instead
            // of the whole table; without it every sweep was a sequential scan,
            // six seconds over two million rows.
            await ddl.ensureObject("Creating idx_jobs_finished", `
                CREATE INDEX IF NOT EXISTS idx_jobs_finished
                ON ${table()}(status, updated_at)
                WHERE status IN ('succeeded', 'failed')
            `);

            const ready = await ddl.isReadable(table());

            if (ready) {
                // No retention sweep here. It used to run at boot and only at
                // boot: awaited before the server served, a sequential scan of
                // the whole table, and never again for as long as the pod lived
                // — a worker up for three weeks held seven times the rows
                // retention meant to keep. The worker runs `sweepExpired` on a
                // timer instead.

                // Payloads are arbitrary application data — a webhook body, a
                // user id, whatever was passed — and a writable queue lets any
                // signed-in user schedule work of their choosing under the
                // server's own authority. Same reasoning, and the same
                // unconditional re-application, as `cron_claims`.
                await ddl.step("Revoking end-user access to jobs", () =>
                    exec(revokeInternalTableSql(frameworkTableSchema(), "jobs")));

                await ddl.ensureObject(`Creating ${ENQUEUE_FUNCTION}`, `
                    CREATE OR REPLACE FUNCTION ${ENQUEUE_FUNCTION}(
                        p_task text, p_payload jsonb, p_run_at timestamptz,
                        p_max_attempts integer, p_idempotency_key text
                    ) RETURNS text
                    LANGUAGE sql
                    SECURITY DEFINER
                    SET search_path = pg_catalog, pg_temp
                    AS $fn$
                        SELECT pg_notify('${JOBS_NOTIFY_CHANNEL}', ${NOTIFY_PAYLOAD("p_run_at")}),
                               pg_notify('${LEGACY_JOBS_NOTIFY_CHANNEL}', ${NOTIFY_PAYLOAD("p_run_at")});
                        INSERT INTO ${table()} (task, payload, run_at, max_attempts, idempotency_key)
                        VALUES (p_task, p_payload, p_run_at, p_max_attempts, p_idempotency_key)
                        ON CONFLICT DO NOTHING
                        RETURNING id
                    $fn$
                `);
                // Re-applied every boot: a new function is executable by PUBLIC
                // until told otherwise, and the request role may be provisioned
                // after the function was first made.
                await ddl.step(`Granting ${ENQUEUE_FUNCTION} to the request role`, async () => {
                    await exec(`REVOKE ALL ON FUNCTION ${ENQUEUE_SIGNATURE} FROM PUBLIC`);
                    await exec(grantExecuteToRequestRolesSql(ENQUEUE_SIGNATURE));
                });
                enqueueInTransaction = firstSqlRow<{ present: boolean }>(await exec(
                    `SELECT to_regprocedure('${ENQUEUE_SIGNATURE}') IS NOT NULL AS present`
                ))?.present === true;
                if (!enqueueInTransaction) {
                    logger.warn(
                        `⚠️ [jobs] ${ENQUEUE_FUNCTION} could not be created, so a job enqueued inside a write ` +
                        "commits on its own: it stays queued if the write rolls back."
                    );
                }

                logger.info("✅ Job queue table ready");
            } else {
                logger.error(
                    `❌ [jobs] ${table()} is unavailable — nothing can be queued and nothing queued earlier ` +
                    "will run. Callers fall back to running the work inline."
                );
            }
        },

        async insert(job): Promise<string | null> {
            const params = [
                job.task,
                JSON.stringify(job.payload ?? null),
                job.runAt.toISOString(),
                job.maxAttempts,
                job.idempotencyKey ?? null
            ];
            // Inside a write: on its transaction, through the definer function
            // — see `ENQUEUE_FUNCTION`. Checked and used with no `await`
            // between, so the transaction cannot close in the gap.
            const ambient = enqueueInTransaction ? currentAmbientTransaction() : undefined;
            if (ambient) {
                const rows = await ambient.exec(
                    `SELECT ${ENQUEUE_FUNCTION}($1::text, $2::jsonb, $3::timestamptz, $4::integer, $5::text) AS id`,
                    params
                );
                return (rows?.[0]?.id as string | null | undefined) ?? null;
            }
            try {
                // The notification rides the insert's own statement, so it
                // is sent exactly when the row commits.
                const rows = await exec(
                    `WITH inserted AS (
                         INSERT INTO ${table()} (task, payload, run_at, max_attempts, idempotency_key)
                         VALUES ($1, $2::jsonb, $3, $4, $5)
                         RETURNING id, run_at
                     )
                     SELECT id, pg_notify('${JOBS_NOTIFY_CHANNEL}', ${NOTIFY_PAYLOAD("run_at")}) AS notified,
                            pg_notify('${LEGACY_JOBS_NOTIFY_CHANNEL}', ${NOTIFY_PAYLOAD("run_at")}) AS notified_legacy
                     FROM inserted`,
                    params
                );
                return (rows?.[0]?.id as string) ?? null;
            } catch (error) {
                // The losing side of an idempotency race. Not an error: the
                // work the caller wanted is already queued, which is the
                // outcome they asked for.
                if (isUniqueViolation(error)) return null;
                throw error;
            }
        },

        async claim(limit: number, workerId: string, tasks?: readonly string[]): Promise<JobRecord[]> {
            if (tasks && tasks.length === 0) return [];
            // One placeholder per task rather than an array parameter: every
            // driver binds a string, and not every driver binds an array.
            const taskFilter = tasks
                ? `AND task IN (${tasks.map((_, i) => `$${i + 3}`).join(", ")})`
                : "";
            // `FOR UPDATE SKIP LOCKED` is the whole design. The inner select
            // takes row locks on the jobs it picks and *skips* any a concurrent
            // worker already holds, so N workers polling the same table divide
            // the work instead of contending for the head of it — and no job is
            // ever handed to two of them.
            //
            // `attempts` is incremented here, on claim, rather than on failure.
            // A worker that is killed mid-job never reports anything, so
            // counting on failure would let a job that crashes the process be
            // retried forever, once per restart, taking the process down each
            // time.
            const rows = await exec(
                `UPDATE ${table()} SET
                    status = 'running',
                    attempts = attempts + 1,
                    locked_at = now(),
                    locked_by = $2,
                    updated_at = now()
                 WHERE id IN (
                     SELECT id FROM ${table()}
                     WHERE status = 'pending' AND run_at <= now() ${taskFilter}
                     ORDER BY run_at, created_at
                     LIMIT $1
                     FOR UPDATE SKIP LOCKED
                 )
                 RETURNING *`,
                [limit, workerId, ...(tasks ?? [])]
            );
            return sqlRows<JobRow>(rows).map(toRecord);
        },

        async complete(id: string, claim: JobClaim): Promise<void> {
            const rows = await exec(
                `UPDATE ${table()} SET status = 'succeeded', locked_at = NULL, locked_by = NULL,
                        last_error = NULL, updated_at = now()
                 WHERE ${HELD_BY_CLAIM}
                 RETURNING id`,
                [id, claim.workerId, claim.attempt]
            );
            if (sqlRows(rows).length === 0) warnStaleOutcome(id, claim, "success");
        },

        async fail(id: string, error: string, retryAt: Date | null, claim: JobClaim): Promise<void> {
            const rows = retryAt
                ? await exec(
                    `UPDATE ${table()} SET status = 'pending', run_at = $4, locked_at = NULL,
                            locked_by = NULL, last_error = $5, updated_at = now()
                     WHERE ${HELD_BY_CLAIM}
                     RETURNING id`,
                    [id, claim.workerId, claim.attempt, retryAt.toISOString(), error]
                )
                : await exec(
                    `UPDATE ${table()} SET status = 'failed', locked_at = NULL, locked_by = NULL,
                            last_error = $4, updated_at = now()
                     WHERE ${HELD_BY_CLAIM}
                     RETURNING id`,
                    [id, claim.workerId, claim.attempt, error]
                );
            if (sqlRows(rows).length === 0) warnStaleOutcome(id, claim, "failure");
        },

        async heartbeat(id: string, claim: JobClaim): Promise<boolean> {
            const rows = await exec(
                `UPDATE ${table()} SET locked_at = now()
                 WHERE ${HELD_BY_CLAIM}
                 RETURNING id`,
                [id, claim.workerId, claim.attempt]
            );
            return sqlRows(rows).length > 0;
        },

        async reapExpired(visibilityTimeoutMs: number): Promise<number> {
            // A worker killed while holding a job cannot release it, so nothing
            // but a timeout will ever free the row. Jobs that still have
            // attempts left go back to `pending`; the rest are dead-lettered
            // with an error that says what happened, because "attempts: 3,
            // lastError: null" is otherwise a genuinely baffling row to find.
            const seconds = Math.max(1, Math.round(visibilityTimeoutMs / 1000));

            const revived = await exec(
                `UPDATE ${table()} SET status = 'pending', locked_at = NULL, locked_by = NULL,
                        last_error = 'Worker stopped responding; the job was reclaimed', updated_at = now()
                 WHERE status = 'running'
                   AND locked_at < now() - make_interval(secs => $1)
                   AND attempts < max_attempts
                 RETURNING id`,
                [seconds]
            );

            const buried = await exec(
                `UPDATE ${table()} SET status = 'failed', locked_at = NULL, locked_by = NULL,
                        last_error = 'Worker stopped responding on the final attempt', updated_at = now()
                 WHERE status = 'running'
                   AND locked_at < now() - make_interval(secs => $1)
                   AND attempts >= max_attempts
                 RETURNING id`,
                [seconds]
            );

            const count = (revived?.length ?? 0) + (buried?.length ?? 0);
            if (count > 0) {
                logger.warn(
                    `[jobs] Reclaimed ${count} job(s) from a worker that stopped responding ` +
                    `(${revived?.length ?? 0} retryable, ${buried?.length ?? 0} dead-lettered)`
                );
            }
            return count;
        },

        async sweepExpired(): Promise<number> {
            // `SKIP LOCKED`, so replicas sweeping at once divide the rows
            // rather than queue behind each other's batch. The count comes back
            // as one row, not one id per deleted job.
            let total = 0;
            for (;;) {
                const rows = await exec(
                    `WITH swept AS (
                         DELETE FROM ${table()}
                         WHERE id IN (
                             SELECT id FROM ${table()}
                             WHERE (status = 'succeeded' AND updated_at < now() - make_interval(days => $1))
                                OR (status = 'failed'    AND updated_at < now() - make_interval(days => $2))
                             LIMIT $3
                             FOR UPDATE SKIP LOCKED
                         )
                         RETURNING 1
                     )
                     SELECT count(*)::int AS deleted FROM swept`,
                    [SUCCEEDED_RETENTION_DAYS, FAILED_RETENTION_DAYS, RETENTION_BATCH]
                );
                const deleted = Number(firstSqlRow<{ deleted: number }>(rows)?.deleted ?? 0);
                total += deleted;
                if (deleted < RETENTION_BATCH) return total;
            }
        },

        async subscribe(onWake: (runAtMs?: number) => void, onReconnect: () => void): Promise<() => Promise<void>> {
            if (!admin.listen) {
                throw new Error("this database driver has no notifications");
            }
            return admin.listen(JOBS_NOTIFY_CHANNEL, (payload) => {
                const runAtMs = Number(payload);
                onWake(Number.isFinite(runAtMs) && runAtMs > 0 ? runAtMs : undefined);
            }, { onReconnect });
        },

        async fetch(id: string): Promise<JobRecord | null> {
            const rows = await exec(`SELECT * FROM ${table()} WHERE id = $1`, [id]);
            const row = firstSqlRow<JobRow>(rows);
            return row ? toRecord(row) : null;
        }
    };
}
