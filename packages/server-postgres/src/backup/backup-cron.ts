/**
 * Scheduled backups, wired into the server cron system.
 *
 * A backend enables nightly (or custom-schedule) backups by dropping a cron
 * file that default-exports {@link createBackupCron}. The heavy lifting —
 * dump, upload, prune — reuses the same primitives as the CLI so behaviour
 * is identical between a manual `cora db backup` and an automated run.
 */
import fs from "fs";
import type { CronJobDefinition } from "@corabase/types";
import type { StorageController } from "@corabase/server";
import { logger } from "@corabase/server";
import { pgToolVariable, resolvePgBinary, type PgTool } from "./pg-binary";
import {
    BackupDestination,
    parseBackupDestination,
    parseDbNameFromUrl,
    resolveConnectionString
} from "./pg-tools";
// NOTE: `./backup-service` pulls in `execa` (ESM-only). It is imported
// lazily inside the handler so the pure `backupCronConfigFromEnv` parser can
// be unit-tested under CommonJS without loading it.

export interface BackupCronConfig {
    /** Cron expression, e.g. `"0 3 * * *"` for 03:00 daily. */
    schedule: string;
    /** Postgres connection string. Defaults to `DATABASE_URL`. */
    connectionString: string;
    /** Where backups are written: a local path or an `s3://` / `gs://` URL. */
    destination: BackupDestination;
    /**
     * Storage controller used for `s3`/`gcs` destinations. Reuse the one the
     * backend already configured (S3/GCS/Local StorageController). Not needed
     * for local destinations.
     */
    storage?: StorageController;
    /** Delete backups older than this many days. `0` disables pruning. */
    retentionDays?: number;
    /** Always keep at least this many recent backups regardless of age. */
    keepMinimum?: number;
    /**
     * Schemas to exclude from the dump. Defaults to none, the same as
     * `cora db backup` — see {@link createBackupCron} for why `cora` in
     * particular must stay in.
     */
    excludeSchemas?: string[];
    /** Cron job display name. */
    name?: string;
    /** Whether the job is enabled. */
    enabled?: boolean;
}

export interface EnvResolution {
    /** Resolved config, present when a schedule is configured. */
    config?: Omit<BackupCronConfig, "storage">;
    /** True when `BACKUP_SCHEDULE` is unset — the cron should be a no-op. */
    disabled?: boolean;
    /** Human-readable reason the config could not be built. */
    error?: string;
}

/**
 * Build backup-cron config purely from environment variables.
 * Recognised keys:
 *   - `BACKUP_SCHEDULE`        cron expression (required to enable)
 *   - `BACKUP_DESTINATION`     local path or `s3://` / `gs://` URL (required)
 *   - `BACKUP_RETENTION_DAYS`  integer days (optional)
 *   - `BACKUP_KEEP_MINIMUM`    integer count (optional)
 *   - `DATABASE_URL`           connection string
 *
 * Pure and side-effect free so it can be unit-tested without a database.
 */
export function backupCronConfigFromEnv(env: Record<string, string | undefined>): EnvResolution {
    const schedule = env.BACKUP_SCHEDULE?.trim();
    if (!schedule) {
        return { disabled: true };
    }

    const connectionString = resolveConnectionString(env);
    if (!connectionString) {
        return { error: "BACKUP_SCHEDULE is set but DATABASE_URL is not configured." };
    }

    const destinationRaw = env.BACKUP_DESTINATION?.trim();
    if (!destinationRaw) {
        return { error: "BACKUP_SCHEDULE is set but BACKUP_DESTINATION is not configured." };
    }
    const destination = parseBackupDestination(destinationRaw);

    const retentionDays = parseOptionalInt(env.BACKUP_RETENTION_DAYS);
    if (retentionDays === "invalid") {
        return { error: `BACKUP_RETENTION_DAYS must be an integer, got "${env.BACKUP_RETENTION_DAYS}".` };
    }
    const keepMinimum = parseOptionalInt(env.BACKUP_KEEP_MINIMUM);
    if (keepMinimum === "invalid") {
        return { error: `BACKUP_KEEP_MINIMUM must be an integer, got "${env.BACKUP_KEEP_MINIMUM}".` };
    }

    return {
        config: {
            schedule,
            connectionString,
            destination,
            retentionDays: retentionDays ?? undefined,
            keepMinimum: keepMinimum ?? undefined
        }
    };
}

function parseOptionalInt(value: string | undefined): number | null | "invalid" {
    if (value === undefined || value.trim() === "") return null;
    const n = Number(value);
    if (!Number.isInteger(n) || n < 0) return "invalid";
    return n;
}

/**
 * Create a {@link CronJobDefinition} that dumps the database, uploads the
 * result to the configured destination, and prunes old backups. Object
 * destinations require {@link BackupCronConfig.storage}.
 *
 * The dump excludes nothing unless `excludeSchemas` says otherwise, and that
 * default is not this function's to set: the option goes to `createDump`
 * untouched, so `buildPgDumpArgs` decides for the cron and `cora db backup`
 * alike. The cron used to carry its own default of `["rebase"]`, meant to
 * leave out Atlas's revision table, and it left out a lot more. That schema
 * (`cora` now) is where the framework keeps
 * everything that is not a collection: the auth tables (`users`, identities,
 * refresh tokens, MFA factors, recovery codes, `app_config`, `schema_meta`),
 * API keys, record history, the job queue, cron logs, channel history,
 * branches and idempotency keys. It also holds the functions that every
 * generated RLS policy and CDC trigger calls (`cora.uid()`,
 * `cora.roles()`, `cora.cora_cdc_notify()`).
 *
 * None of that can be left for boot to rebuild. Boot recreates the tables
 * and functions, but never the rows in them. And a dump that has a policy
 * or trigger on a `public` table without the function it calls cannot be
 * restored into an empty database: `pg_restore --exit-on-error` stops at
 * the first such statement, and every collection's generated policies call
 * `cora.uid()`. So every scheduled backup lost every user account, and
 * could not be restored anyway, while `cora db backup` took a complete
 * one. The revision table belongs in a backup too: without it, a restored
 * database has tables but no record of the migrations that made them.
 */
export function createBackupCron(config: BackupCronConfig): CronJobDefinition {
    const dbName = parseDbNameFromUrl(config.connectionString) ?? "database";
    if (config.enabled ?? true) warnOfMissingTools(config.name ?? "Scheduled database backup");

    const job: CronJobDefinition = {
        name: config.name ?? "Scheduled database backup",
        schedule: config.schedule,
        description: "Dumps the Postgres database and uploads it to the configured backup destination.",
        enabled: config.enabled ?? true,
        // Backups of a large database can take a while; allow up to an hour.
        timeoutSeconds: 3600,
        async handler({ log }) {
            const { createDump, discardPartialDump, pruneBackups, uploadBackup, validateDump } =
                await import("./backup-service");
            const { destination } = config;

            if (destination.kind !== "local" && !config.storage) {
                throw new Error(
                    `Backup destination is ${destination.kind} but no storage controller was provided. ` +
                    "Pass the backend's configured StorageController to createBackupCron({ storage })."
                );
            }

            log(`Starting backup of "${dbName}"…`);
            const outDir = destination.kind === "local" ? destination.path : undefined;
            const dump = await createDump({
                connectionString: config.connectionString,
                dbName,
                outDir,
                excludeSchemas: config.excludeSchemas
            });
            log(`Dump created: ${dump.fileName} (${formatBytes(dump.sizeBytes)})`);

            // Validate BEFORE pruning: a corrupt-but-exit-0 dump must never be
            // the reason the last good backup gets deleted.
            const check = await validateDump(dump.localFile);
            if (!check.ok) {
                // Discarded for every destination, the roles sidecar with it.
                // On a local one the file *is* the backup: left behind, it
                // keeps a valid backup's name, and retention — which ranks by
                // timestamp and never opens a file — counts it among the
                // newest it keeps while pruning a real backup beneath it.
                if (dump.globalsFile) discardPartialDump(dump.globalsFile);
                discardPartialDump(dump.localFile);
                throw new Error(`New backup failed validation — skipping upload and pruning to protect existing backups. ${check.reason}`);
            }

            let storedKey = dump.localFile;
            try {
                if (destination.kind !== "local") {
                    const uploaded = await uploadBackup(config.storage!, dump.localFile, destination);
                    storedKey = uploaded.storageUrl;
                    log(`Uploaded to ${uploaded.storageUrl}`);
                    // Upload the roles sidecar so a restore can recreate the
                    // roles the dump's GRANT/RLS statements depend on.
                    if (dump.globalsFile && fs.existsSync(dump.globalsFile)) {
                        const g = await uploadBackup(config.storage!, dump.globalsFile, destination);
                        log(`Uploaded roles sidecar to ${g.storageUrl}`);
                    }
                }
            } finally {
                // For object-storage destinations the local dump was a temp
                // file — remove it once uploaded (or on failure).
                if (destination.kind !== "local" && fs.existsSync(dump.localFile)) {
                    fs.unlinkSync(dump.localFile);
                }
                if (dump.globalsFile && destination.kind !== "local" && fs.existsSync(dump.globalsFile)) {
                    fs.unlinkSync(dump.globalsFile);
                }
            }

            let pruned: string[] = [];
            if (config.retentionDays && config.retentionDays > 0) {
                pruned = await pruneBackups(
                    destination,
                    { retentionDays: config.retentionDays, keepMinimum: config.keepMinimum, database: dbName },
                    config.storage
                );
                if (pruned.length > 0) {
                    log(`Pruned ${pruned.length} backup(s) older than ${config.retentionDays} day(s).`);
                }
            }

            return {
                backup: storedKey,
                sizeBytes: dump.sizeBytes,
                pruned: pruned.length
            };
        }
    };

    // How the Backups panel finds this job among the project's crons: its id is
    // the cron file's name and its display name is configurable. A registry
    // symbol, so `@corabase/server` reads it without importing this package
    // (it must not), and non-enumerable, so a spread or a JSON dump of the
    // definition is unchanged. See `readBackupSchedule` in the server package.
    // Under both names: a server package that reads the pre-rename symbol
    // (`rebase.backupCron`) still finds it.
    Object.defineProperty(job, Symbol.for("corabase.backupCron"), { value: true });
    Object.defineProperty(job, Symbol.for("rebase.backupCron"), { value: true });
    return job;
}

/**
 * Say at registration, not at 03:00, that the job cannot run.
 *
 * Each run needs `pg_dump` for the dump and `pg_dumpall` for the roles
 * sidecar. Without them every run fails with "Could not find the 'pg_dump'
 * binary", and that was the first an operator heard of it — a runtime image
 * once shipped without the client tools, and every nightly backup failed.
 */
function warnOfMissingTools(jobName: string): void {
    const needed: PgTool[] = ["pg_dump", "pg_dumpall"];
    const missing = needed.filter(tool => !resolvePgBinary(tool));
    if (missing.length === 0) return;
    logger.error(
        `"${jobName}" is scheduled, but ${missing.map(tool => `'${tool}'`).join(" and ")} ` +
        `${missing.length > 1 ? "were" : "was"} not found on this machine, so every run will fail. ` +
        "Install the PostgreSQL client tools (the same major version as the server, or newer), " +
        `or set ${missing.map(pgToolVariable).join(" / ")} to the binary.`
    );
}

function formatBytes(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}
