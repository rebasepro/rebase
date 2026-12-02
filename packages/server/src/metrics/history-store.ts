/**
 * A little history for the metrics this process already keeps.
 *
 * ## Why this is in the framework and not in the cloud console
 *
 * The console wants to draw "CPU over the last hour". The obvious way to get it
 * on GKE is Cloud Monitoring, which already collects exactly this — and which
 * would make the panel unportable the day the platform moves, for a feature
 * every self-hoster also wants. So the history lives where the runtime lives:
 * the process samples ITSELF, into its OWN database, and anything that can read
 * the database can draw the chart. No cluster, no metrics-server, no vendor.
 *
 * That is the same rule the binder follows — the cloud is a better
 * implementation behind the same interface, never a different one.
 *
 * ## Why it stays cheap
 *
 * One row per series per instance per minute. Three series across two replicas
 * is 8,640 rows a day, and the sweep below bounds the window, so the table settles
 * at a size measured in megabytes. It is deliberately NOT a general time-series
 * store: no labels, no cardinality to explode, no per-request rows.
 *
 * A minute is the resolution because that is what the question needs — "was it
 * slow at 15:40", "did my deploy cause that" — and because a finer grain buys
 * nothing a reader can see on a chart of an hour.
 */
/**
 * The positional-parameter shape every store in this package settles on.
 *
 * The bootstrapper's own `SqlExec` takes an options object; each store wraps it
 * once and reads better for it. Same two shapes, same reason, as `job-store`.
 */
import { frameworkTableSchema } from "@corabase/types";
import { revokeInternalTableSql, sqlRows } from "@corabase/common";


export type Exec = (sql: string, params?: unknown[]) => Promise<unknown>;

/** Where the samples live. Framework-owned, like `corabase.jobs`. */
export function metricsHistoryTable(): string {
    return `${frameworkTableSchema()}.metric_samples`;
}

/**
 * How long a sample is kept.
 *
 * Two weeks answers "is this worse than last week" and stops well short of
 * being an archive. Anything that needs to outlive it — billing, capacity
 * planning — is a rollup somebody else owns, not a longer retention here.
 *
 * Read it as "14 days, or since this process started, whichever is longer": the
 * sweep runs at boot and nowhere else, so a pod up for 90 days holds 90 days.
 * That is a deliberate trade rather than an oversight — a cron for it would be
 * machinery for a table that stays trivial either way, and reads are bounded by
 * the index regardless — but the table does not "reach a steady size and stay
 * there" on a long-lived pod, which an earlier version of this comment claimed.
 */
export const RETENTION_DAYS = 14;

/** How often the process samples itself. Matched to the resolution it stores. */
export const SAMPLE_INTERVAL_MS = 60_000;

/**
 * The series this records. A closed set on purpose — see the cardinality note.
 *
 * A list rather than only a union, because the route validates against it: an
 * unknown `?series=` must be a named 400 rather than an empty chart, which
 * reads exactly like a quiet period.
 *
 * **It lists what `sampleSelf` actually writes, and nothing else.** It used to
 * also name `requests_total`, `errors_total` and `event_loop_delay_ms`, none of
 * which anything ever recorded — so those three were *valid* parameters that
 * returned `points: []`, which is precisely the empty chart the 400 two
 * paragraphs up exists to prevent. A declared-but-unwritten series is worse
 * than an absent one: the 400 tells you the name is wrong, and the empty array
 * tells you the app was quiet.
 *
 * `event_loop_delay_ms` kept its place by gaining a sampler, because it is the
 * one signal here that says whether the process is *healthy* rather than how
 * much it is using, and it has no counter semantics to get wrong.
 *
 * Requests and errors are NOT the registry's cumulative counters, which reset
 * on restart and are not monotonic when summed across replicas — a rolling
 * deploy would draw a cliff that looks like traffic collapsing. They are
 * per-minute deltas per surface, written by `recordRequestDeltas`; see
 * {@link REQUEST_DELTA_SERIES}. Every name here has a writer: `sampleSelf` for
 * the first three, `recordRequestDeltas` for the rest.
 */
export const METRIC_SERIES = [
    "cpu_millicores",
    "memory_bytes",
    "event_loop_delay_ms",
    // Requests and errors per surface, as PER-MINUTE DELTAS — see
    // `REQUEST_DELTA_SERIES` below for why deltas and not the counters.
    "requests_data", "errors_data",
    "requests_auth", "errors_auth",
    "requests_storage", "errors_storage",
    "requests_functions", "errors_functions",
    "requests_app", "errors_app"
] as const;

export type MetricSeries = (typeof METRIC_SERIES)[number];

/**
 * The surfaces whose requests are recorded over time.
 *
 * `admin`, `meta` and `other` are left out on purpose: they are the console and
 * tooling reading the backend, and on a quiet project they are most of the
 * traffic — a chart of them would be a chart of somebody looking at the chart.
 */
export const RECORDED_SURFACES = ["data", "auth", "storage", "functions", "app"] as const;

export type RecordedSurface = (typeof RECORDED_SURFACES)[number];

/**
 * The delta series: "requests this instance handled in this minute".
 *
 * ## Why deltas and not the counters
 *
 * The registry's request counters are cumulative and reset when the process
 * does, and a resetting counter summed across replicas is not monotonic: a
 * rolling deploy draws a cliff that looks like traffic collapsing. A delta has
 * none of that. It never goes backwards, a restart is simply a new process
 * whose first delta is its own count since boot, and the sum of deltas across
 * replicas is the deployment's true figure for the minute.
 *
 * A delta of zero is NOT written — a quiet project would otherwise write ten
 * zero rows a minute per instance for nothing — so a read fills zeros back in,
 * but only for minutes some instance was alive (see {@link readSeriesBatch}).
 */
export const REQUEST_DELTA_SERIES: readonly MetricSeries[] = RECORDED_SURFACES.flatMap(surface => [
    `requests_${surface}` as const,
    `errors_${surface}` as const
]);

/** Whether a series is a per-minute delta, zero-filled on read. */
export function isDeltaSeries(series: MetricSeries): boolean {
    return REQUEST_DELTA_SERIES.includes(series);
}

/**
 * The series every live instance writes every tick, and so the one a read uses
 * to tell "running and quiet" (a zero) from "not running" (a gap).
 */
export const LIVENESS_SERIES: MetricSeries = "memory_bytes";

export interface MetricSample {
    at: Date;
    series: MetricSeries;
    value: number;
}

/**
 * Create the table and sweep what has aged out.
 *
 * Called at boot, beside the job and cron stores, and for the same reason they
 * do it there: the only moment the schema is guaranteed to be reachable and
 * nobody is mid-request.
 */
export async function ensureMetricsHistory(exec: Exec): Promise<void> {
    await exec(`
        CREATE TABLE IF NOT EXISTS ${metricsHistoryTable()} (
            at        timestamptz      NOT NULL,
            series    text             NOT NULL,
            instance  text             NOT NULL,
            value     double precision NOT NULL,
            PRIMARY KEY (series, instance, at)
        )
    `, []);

    // (series, at DESC) rather than the primary key's order: every read is
    // "this series across all instances, bounded by time", and the PK leads with
    // instance, which is the wrong first column for that scan.
    await exec(`
        CREATE INDEX IF NOT EXISTS metric_samples_series_recent
            ON ${metricsHistoryTable()} (series, at DESC)
    `, []);

    // Framework-internal, so the end-user role must not be able to address it.
    //
    // The driver grants `cora_user` full DML across the schemas a project
    // uses, plus `ALTER DEFAULT PRIVILEGES` so tables created later inherit it —
    // and this one is created later, at boot. Without the revoke, an
    // authenticated request could read and write another deployment's process
    // metrics, and `pnpm rls:check` correctly called that `[critical]
    // rls-disabled` the first time CI saw the table.
    //
    // REVOKE rather than `ENABLE ROW LEVEL SECURITY`, matching every other table
    // in `CORABASE_INTERNAL_TABLES`: RLS with no policy denies the same rows but
    // is the weaker statement, because the grant survives and a later policy
    // reopens it. There is no row here any end user should reach, so "this role
    // has no privilege at all" is the honest encoding. The owner connection the
    // recorder runs on is unaffected.
    await exec(revokeInternalTableSql(frameworkTableSchema(), "metric_samples"), []);

    await sweepMetricsHistory(exec);
}

/**
 * {@link ensureMetricsHistory} for a backend that changes nothing in its
 * database: the table is read, never made, and its absence is an error — which
 * the caller turns into "no history", the same outcome as a create that failed.
 * The sweep still runs: it deletes rows, and keeping the table bounded is not a
 * schema change.
 */
export async function adoptExistingMetricsHistory(exec: Exec): Promise<void> {
    try {
        await exec(`SELECT at, series, instance, value FROM ${metricsHistoryTable()} WHERE false`, []);
    } catch (error) {
        throw new Error(
            `${metricsHistoryTable()} is missing or out of date, and this backend changes nothing in its database`,
            { cause: error }
        );
    }
    await sweepMetricsHistory(exec);
}

/**
 * Swept at boot rather than by a cron, so a deployment that runs no scheduler
 * still stays bounded. A DELETE is the right tool at this size — a few thousand
 * rows a day — and partitioning would be machinery for a table that never gets
 * big.
 */
async function sweepMetricsHistory(exec: Exec): Promise<void> {
    await exec(
        `DELETE FROM ${metricsHistoryTable()} WHERE at < now() - make_interval(days => $1)`,
        [RETENTION_DAYS]
    );
}

/**
 * What this process is using right now.
 *
 * `process.cpuUsage()` is cumulative, so a rate needs two readings and the gap
 * between them — which is why the previous one is threaded through rather than
 * held in a module global: a module global is shared by every test in a file
 * and makes the first assertion depend on whatever ran before it.
 */
export function sampleSelf(
    previous: { cpu: NodeJS.CpuUsage; at: number } | null,
    now = Date.now(),
    /**
     * Mean event-loop delay over the last window, in milliseconds, or undefined
     * where it cannot be measured. Passed in rather than read here so this
     * function stays pure: the histogram is a stateful handle the recorder owns.
     */
    eventLoopDelayMs?: number
): { samples: Omit<MetricSample, "at">[]; cursor: { cpu: NodeJS.CpuUsage; at: number } } {
    const cpu = process.cpuUsage();
    const memory = process.memoryUsage();
    const samples: Omit<MetricSample, "at">[] = [
        { series: "memory_bytes", value: memory.rss }
    ];

    // Only when it was actually measured. Zero is a real and common reading for
    // an idle process, so a `?? 0` here would be indistinguishable from a
    // healthy one — the same substitution this module rejects everywhere else.
    if (typeof eventLoopDelayMs === "number" && Number.isFinite(eventLoopDelayMs)) {
        samples.push({ series: "event_loop_delay_ms", value: eventLoopDelayMs });
    }

    if (previous) {
        const elapsedMs = now - previous.at;
        if (elapsedMs > 0) {
            // Microseconds of CPU over milliseconds of wall clock, as
            // millicores: 1000m is one core saturated for the whole window.
            const usedMicros = (cpu.user - previous.cpu.user) + (cpu.system - previous.cpu.system);
            samples.push({ series: "cpu_millicores", value: (usedMicros / 1000 / elapsedMs) * 1000 });
        }
    }

    return { samples, cursor: { cpu, at: now } };
}

/**
 * Write one tick's samples, for one instance.
 *
 * ## Why `instance` is part of the key
 *
 * A tenant's replicas share one database, and each records its OWN process. Key
 * a row by `(series, minute)` alone and the pods overwrite each other every
 * tick: one pod at 5m and another at 500m leave whichever wrote last, so a
 * scaled-out tenant charts one arbitrary replica and calls it the app. Adding
 * the instance makes each pod its own row, and lets the read decide whether the
 * question is "the whole deployment" or "which pod is hot".
 *
 * Cardinality stays bounded: rows are series × replicas × minutes, and replicas
 * are capped by the autoscaling ceiling. Six pods is ~43k rows a day and a
 * fortnight of them is well under a million.
 */
export async function recordSamples(
    exec: Exec,
    samples: Omit<MetricSample, "at">[],
    instance: string,
    at: Date = new Date()
): Promise<void> {
    if (samples.length === 0) return;
    // Truncated to the minute, so a pod restarting mid-minute overwrites its own
    // earlier row rather than adding a second one for the same instant.
    const bucket = new Date(Math.floor(at.getTime() / 60_000) * 60_000);
    for (const s of samples) {
        if (!Number.isFinite(s.value)) continue;
        await exec(
            `INSERT INTO ${metricsHistoryTable()} (at, series, instance, value)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (series, instance, at) DO UPDATE SET value = EXCLUDED.value`,
            [bucket, s.series, instance, s.value]
        );
    }
}

/**
 * How a series combines across the replicas that reported it.
 *
 * Not one answer for everything, because the right one differs by what the
 * number means. CPU and memory are consumption: the deployment's figure is the
 * sum, and a mean would make scaling out look like it reduced usage. A queue
 * depth or an event-loop delay is a condition each process is independently in,
 * and summing those produces a number no single pod ever experienced.
 */
const COMBINE: Record<MetricSeries, "sum" | "avg"> = {
    cpu_millicores: "sum",
    memory_bytes: "sum",
    event_loop_delay_ms: "avg",
    // Each replica's delta is its own share of the minute's traffic, so the
    // deployment's figure is their sum.
    requests_data: "sum",
    errors_data: "sum",
    requests_auth: "sum",
    errors_auth: "sum",
    requests_storage: "sum",
    errors_storage: "sum",
    requests_functions: "sum",
    errors_functions: "sum",
    requests_app: "sum",
    errors_app: "sum"
};

/** How a series combines across replicas. Exported for the route's tests. */
export function combineOf(series: MetricSeries): "sum" | "avg" {
    return COMBINE[series];
}

export interface SeriesPoint {
    at: string;
    /** The deployment's figure, combined per `COMBINE`. */
    value: number;
    /** How many instances reported in this bucket. */
    instances: number;
}

/**
 * Read one series over a window, oldest first — the order a chart draws in.
 *
 * Combined across instances rather than returned per-pod. A chart of "this
 * app's CPU" is the question people ask; "which pod is hot" is answered by the
 * live panel, which already lists instances individually and does not need
 * history to do it.
 *
 * `instances` rides along because a sum whose contributor count changed is not
 * comparable with itself: CPU doubling because the app got busy and CPU
 * doubling because it scaled from one replica to two are different events, and
 * a line chart alone cannot tell them apart.
 */
export async function readSeries(
    exec: Exec,
    series: MetricSeries,
    sinceMinutes: number
): Promise<SeriesPoint[]> {
    // A delta series is zero-filled against liveness, which only the batch
    // read knows how to do. One minute per bucket is the same resolution.
    if (isDeltaSeries(series)) {
        const batch = await readSeriesBatch(exec, [series], sinceMinutes, 1);
        return batch[series] ?? [];
    }
    const combine = COMBINE[series] === "avg" ? "avg" : "sum";
    // The current minute is EXCLUDED, and that is not tidiness.
    //
    // Each replica samples on its own phase — `setInterval` from whenever that
    // pod booted — so at 10:45:20 the bucket for 10:45 holds rows from whichever
    // pods have ticked so far, typically one of three. The chart takes the last
    // point as its headline figure, so a three-replica app displayed one
    // replica's CPU as the deployment's, the line ended in a cliff, and the
    // instance step dropped underneath it — which the chart's own caption
    // explains to the reader as a scale-down that never happened.
    //
    // Every live pod has written bucket M-1 before the clock enters M, so the
    // newest bucket returned is complete and its `instances` is the true
    // contributor count. `date_trunc` rather than arithmetic because it matches
    // the recorder's `floor(t / 60_000) * 60_000` exactly, and is
    // timezone-independent on a timestamptz.
    const result = await exec(
        `SELECT at, ${combine}(value) AS value, count(*) AS instances
           FROM ${metricsHistoryTable()}
          WHERE series = $1
            AND at >= now() - make_interval(mins => $2)
            AND at < date_trunc('minute', now())
          GROUP BY at
          ORDER BY at ASC`,
        [series, sinceMinutes]
    );

    return sqlRows<RawPoint>(result).map(r => ({
        at: r.at instanceof Date ? r.at.toISOString() : String(r.at),
        value: Number(r.value),
        instances: Number(r.instances ?? 1)
    }));
}

interface RawPoint { at: Date | string; value: number; instances?: number | string }

/** Cumulative requests and errors per recorded surface, as the registry holds them. */
export type SurfaceTotals = Partial<Record<RecordedSurface, { requests: number; errors: number }>>;

/** The previous cumulative count per delta series — the recorder's cursor. */
export type DeltaCursor = Partial<Record<MetricSeries, number>>;

/**
 * Turn the registry's cumulative counts into this minute's deltas.
 *
 * Pure: the cursor is passed in and the caller decides when to advance it. A
 * series with no previous reading — the first tick after boot — contributes its
 * whole count since boot. A count LOWER than the cursor can only mean the
 * counter restarted, and the honest delta is then the new count itself, never a
 * negative. Zero deltas are left out: nothing is written for them.
 */
export function requestDeltas(
    totals: SurfaceTotals,
    cursor: DeltaCursor
): { series: MetricSeries; value: number; cumulative: number }[] {
    const deltas: { series: MetricSeries; value: number; cumulative: number }[] = [];
    for (const surface of RECORDED_SURFACES) {
        const counts = totals[surface] ?? { requests: 0, errors: 0 };
        const pairs: [MetricSeries, number][] = [
            [`requests_${surface}`, counts.requests],
            [`errors_${surface}`, counts.errors]
        ];
        for (const [series, cumulative] of pairs) {
            const previous = cursor[series] ?? 0;
            const value = cumulative >= previous ? cumulative - previous : cumulative;
            if (value > 0 && Number.isFinite(value)) deltas.push({ series, value, cumulative });
        }
    }
    return deltas;
}

/**
 * Write this tick's request deltas and return the advanced cursor.
 *
 * Each series' cursor moves only when ITS row was written. A failed write
 * leaves it where it was, so the next tick's delta covers both minutes: nothing
 * is lost and nothing is counted twice. Per series rather than per tick,
 * because the rows are separate statements and a failure halfway through must
 * not re-count the half that landed.
 *
 * The upsert ADDS rather than replaces. Two writes for one minute from one
 * instance — two ticks drifting into the same minute, or a container restart
 * that keeps its hostname — are both real traffic, and replacing would drop
 * the first.
 */
export async function recordRequestDeltas(
    exec: Exec,
    totals: SurfaceTotals,
    cursor: DeltaCursor,
    instance: string,
    at: Date = new Date()
): Promise<{ cursor: DeltaCursor; failed: unknown[] }> {
    const bucket = new Date(Math.floor(at.getTime() / 60_000) * 60_000);
    const next: DeltaCursor = { ...cursor };
    const failed: unknown[] = [];
    for (const { series, value, cumulative } of requestDeltas(totals, cursor)) {
        try {
            await exec(
                `INSERT INTO ${metricsHistoryTable()} (at, series, instance, value)
                 VALUES ($1, $2, $3, $4)
                 ON CONFLICT (series, instance, at) DO UPDATE SET value = ${metricsHistoryTable()}.value + EXCLUDED.value`,
                [bucket, series, instance, value]
            );
            next[series] = cumulative;
        } catch (err) {
            failed.push(err);
        }
    }
    return { cursor: next, failed };
}

/** The bucket sizes the batch read accepts, in minutes. */
export const HISTORY_BUCKETS = [1, 5, 30, 180] as const;

export type HistoryBucket = (typeof HISTORY_BUCKETS)[number];

/** The widest window a read may ask for, in minutes: the retention. */
export const MAX_HISTORY_MINUTES = 20_160;

/** How many series one batch read may name. */
export const MAX_BATCH_SERIES = 16;

/**
 * Read several series over a window, bucketed, oldest first.
 *
 * ## The window
 *
 * Buckets are aligned to the epoch and the window ends at the start of the
 * CURRENT bucket, which is excluded for the same reason {@link readSeries}
 * excludes the current minute: it is still being written. The window then
 * reaches back `minutes`, so a 60-minute read at one-minute buckets is at most
 * sixty complete points, and a day at thirty is at most forty-eight.
 *
 * ## Gaps and zeros
 *
 * A delta series stores no zeros, so its read fills them in — but only for a
 * minute in which some instance was alive, which is a minute with a
 * {@link LIVENESS_SERIES} row. A minute nobody was running is absent: a gap on
 * a chart, not a zero, because "the app was down" and "the app was quiet" are
 * different answers. `instances` on a delta point is the number of live
 * instances.
 *
 * ## Within a bucket
 *
 * - a delta series is summed over its minutes: requests in the bucket;
 * - an `avg` series (event-loop delay) is the mean of its per-minute combined
 *   values;
 * - a `sum` gauge (CPU, memory) is ALSO the mean of its per-minute combined
 *   values. Summing thirty minutes of memory would report thirty times the
 *   memory; a gauge is a level, not an amount that accumulates.
 *
 * `instances` is the maximum over the bucket. A bucket with no live minute is
 * absent. Every requested series is a key in the result, an empty array when
 * nothing was recorded in the window.
 */
export async function readSeriesBatch(
    exec: Exec,
    series: readonly MetricSeries[],
    minutes: number,
    bucket: HistoryBucket
): Promise<Record<string, SeriesPoint[]>> {
    const requested = [...new Set(series)];
    const deltas = requested.filter(isDeltaSeries);
    const averaged = requested.filter(s => COMBINE[s] === "avg");
    const bucketSeconds = bucket * 60;

    const result = await exec(
        `WITH win AS (
             SELECT hi - make_interval(mins => $2::int) AS lo, hi
               FROM (SELECT to_timestamp(floor(extract(epoch FROM now()) / $3::int) * $3::int) AS hi) h
         ),
         live AS (
             SELECT s.at, count(*) AS instances
               FROM ${metricsHistoryTable()} s, win
              WHERE s.series = '${LIVENESS_SERIES}' AND s.at >= win.lo AND s.at < win.hi
              GROUP BY s.at
         ),
         per_minute AS (
             SELECT s.series, s.at, sum(s.value) AS total, avg(s.value) AS mean, count(*) AS instances
               FROM ${metricsHistoryTable()} s, win
              WHERE s.series = ANY($1::text[]) AND s.at >= win.lo AND s.at < win.hi
              GROUP BY s.series, s.at
         ),
         minutes AS (
             SELECT d.series, l.at, coalesce(p.total, 0) AS value, l.instances, true AS is_delta
               FROM unnest($4::text[]) AS d(series)
               CROSS JOIN live l
               LEFT JOIN per_minute p ON p.series = d.series AND p.at = l.at
             UNION ALL
             SELECT p.series, p.at,
                    CASE WHEN p.series = ANY($5::text[]) THEN p.mean ELSE p.total END,
                    p.instances, false
               FROM per_minute p
              WHERE NOT (p.series = ANY($4::text[]))
         )
         SELECT series,
                to_timestamp(floor(extract(epoch FROM at) / $3::int) * $3::int) AS at,
                CASE WHEN bool_or(is_delta) THEN sum(value) ELSE avg(value) END AS value,
                max(instances) AS instances
           FROM minutes
          GROUP BY 1, 2
          ORDER BY 1, 2`,
        [requested, minutes, bucketSeconds, deltas, averaged]
    );

    const out: Record<string, SeriesPoint[]> = Object.fromEntries(requested.map(s => [s, [] as SeriesPoint[]]));
    for (const r of sqlRows<RawBatchPoint>(result)) {
        const list = out[r.series];
        if (!list) continue;
        list.push({
            at: r.at instanceof Date ? r.at.toISOString() : new Date(String(r.at)).toISOString(),
            value: Number(r.value),
            instances: Number(r.instances ?? 1)
        });
    }
    return out;
}

interface RawBatchPoint { series: string; at: Date | string; value: number | string; instances?: number | string }
