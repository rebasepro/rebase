import { Hono } from "hono";
import { parseEnvBoolean } from "@corabase/types";
import type { MiddlewareHandler } from "hono";
import {
    HISTORY_BUCKETS,
    MAX_BATCH_SERIES,
    MAX_HISTORY_MINUTES,
    METRIC_SERIES,
    RECORDED_SURFACES,
    type HistoryBucket,
    type MetricSeries,
    type RecordedSurface,
    type SeriesPoint,
    type SurfaceTotals
} from "./history-store.js";
import type { HonoEnv } from "../api/types";
import { safeCompare } from "../auth/crypto-utils";
import { extractBearerToken } from "../auth/bearer-token";
import { classifyProbe, PROBE_REQUESTS_METRIC } from "./probes.js";

/**
 * Runtime metrics, in Prometheus text format.
 *
 * The point of emitting these from the runtime rather than scraping the
 * container is that only the runtime knows what a request *was*. A pod-level CPU
 * graph cannot tell you that auth is slow while data is fine, or that one app is
 * generating all the traffic. Surface by surface is the difference between a
 * chart that looks like observability and one you can act on.
 *
 * Self-hosters get the same endpoint — this is a plain Prometheus target, not a
 * hook into a hosted platform.
 */

/** Which part of the API served a request. */
export type MetricSurface =
    | "data" | "auth" | "storage" | "functions" | "admin" | "meta"
    /**
     * Served by this process but outside the API base path: the app's own
     * pages, its assets, an SSR route. Real traffic, and for a project that
     * serves a site from the same container it is usually MOST of the traffic.
     *
     * It used to be folded into `other` along with unrecognised API paths and
     * the platform's own scrapes, which is how a console table came to read
     * `other 23.0k / functions 11 / auth 4` — a breakdown whose largest row
     * meant nothing at all.
     */
    | "app"
    /** Under the API base path, and not a surface this version serves. */
    | "other";

/**
 * Paths that are the platform OBSERVING this process, not traffic to it.
 *
 * `/metrics` is scraped by the control plane for the console's live view and
 * for the rollout gate, and the middleware is installed on `/*` before the
 * route is mounted — so every scrape counted itself. At a scrape every few
 * seconds that is ~20/min forever, which on a real tenant added up to 23,000
 * requests a day of pure self-observation, dwarfing its actual traffic by
 * three orders of magnitude and putting a 0.0% error rate and a flat 9ms
 * latency over the top of whatever the app was really doing.
 *
 * Excluded rather than relabelled: a request the platform makes to look at the
 * tenant is not the tenant's traffic under any label, and leaving it in a row
 * of its own would still have it dominating every total on the page.
 */
const UNCOUNTED_PATHS = new Set(["/metrics", "/health", "/livez", "/readyz"]);

/** Whether a path is the platform looking in, rather than a request served. */
export function isUncountedPath(pathname: string): boolean {
    return UNCOUNTED_PATHS.has(pathname);
}

/**
 * Whether a request's `status` label counts as an error.
 *
 * A 5xx and nothing else: the server failed. A 4xx is the caller's mistake and
 * a working API answers plenty of them. This is THE definition — the stored
 * per-minute error series use it, and the control plane's rollup of
 * `corabase_requests_total` (`metrics-rollup.ts` in the cloud console) applies
 * the same rule to the same label, which a test on each side pins to one table
 * of statuses.
 */
export function isErrorStatus(status: string | undefined): boolean {
    return (status ?? "").startsWith("5");
}

function isRecordedSurface(surface: string | undefined): surface is RecordedSurface {
    return RECORDED_SURFACES.some(s => s === surface);
}

const LATENCY_BUCKETS_MS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000];

/**
 * How long a query waited for a pooled database connection, in milliseconds —
 * opening one included, when the pool had to. Labelled by data source. See
 * `pool-wait.ts`, which records it, and why it matters there.
 */
export const DB_POOL_WAIT_METRIC = "corabase_db_pool_wait_ms";

/**
 * Buckets for {@link DB_POOL_WAIT_METRIC}. A checkout from a pool with an idle
 * connection takes well under a millisecond, so the low end is finer than a
 * request's: the interesting number is how much of the tail is above zero.
 */
export const POOL_WAIT_BUCKETS_MS = [1, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000];

/**
 * Separators for the composite map keys used internally.
 *
 * ASCII unit/record separators, which cannot appear in a Prometheus metric name
 * and are vanishingly unlikely in a label value. They are written as escape
 * sequences rather than literal control characters so the source stays greppable
 * and diffable.
 */
const LABEL_SEP = "\u001f";
const NAME_SEP = "\u001e";

interface HistogramState {
    counts: number[];
    sum: number;
    total: number;
}

/** A named histogram series: its own bucket bounds, so families can differ. */
interface NamedHistogramState extends HistogramState {
    buckets: readonly number[];
}

/**
 * In-process metric store.
 *
 * Counters reset when the process does, which is exactly what Prometheus
 * expects — it handles resets natively, and a restart is a real event a
 * dashboard should be able to see.
 */
/**
 * Ceiling on distinct label combinations per metric family.
 *
 * Label values that vary without bound are the classic way to take down a
 * Prometheus — and, before that, the process emitting them, since every distinct
 * combination allocates a permanent series. The label set here is derived partly
 * from request paths, so it is reachable by anyone who can send a request.
 * Beyond the cap, series collapse into a single `(other)` bucket: the totals stay
 * correct and memory stops growing.
 */
const MAX_SERIES = 512;

/** A `corabase_*` sample line or its HELP/TYPE line; group 1 is the comment prefix, if any. */
const LEGACY_COPY = /^((?:# (?:HELP|TYPE) )?)corabase_/;

/** Whether to also expose every series under its pre-rename `rebase_*` name (CORABASE_METRICS_LEGACY_NAMES). */
function legacyMetricNames(): boolean {
    return parseEnvBoolean(process.env.CORABASE_METRICS_LEGACY_NAMES) === true;
}

export class MetricsRegistry {
    private requests = new Map<string, number>();
    private latency = new Map<string, HistogramState>();
    private gauges = new Map<string, number>();
    private counters = new Map<string, number>();
    private histograms = new Map<string, NamedHistogramState>();
    private renderHooks: (() => void)[] = [];
    readonly startedAt = Date.now();

    private static labelKey(labels: Record<string, string>): string {
        return Object.entries(labels)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(([k, v]) => `${k}=${v}`)
            .join(LABEL_SEP);
    }

    private static parseLabels(key: string): Record<string, string> {
        if (!key) return {};
        return Object.fromEntries(
            key.split(LABEL_SEP).filter(Boolean).map(pair => {
                const index = pair.indexOf("=");
                return [pair.slice(0, index), pair.slice(index + 1)];
            })
        );
    }

    /**
     * Key a named series.
     *
     * Concatenating a name and its labels without a separator would let metric
     * `corabase_x` with label `y=1` collide with a metric literally named
     * `corabase_xy=1`.
     */
    private static namedKey(name: string, labels: Record<string, string>): string {
        return `${name}${NAME_SEP}${MetricsRegistry.labelKey(labels)}`;
    }

    private static splitNamedKey(key: string): [string, string] {
        const index = key.indexOf(NAME_SEP);
        if (index === -1) return [key, ""];
        return [key.slice(0, index), key.slice(index + NAME_SEP.length)];
    }

    recordRequest(labels: Record<string, string>, durationMs: number): void {
        let key = MetricsRegistry.labelKey(labels);

        if (!this.requests.has(key) && this.requests.size >= MAX_SERIES) {
            // Only the collection label can grow without bound, so only it is
            // collapsed — rewriting a request that never had one would invent a
            // `collection="(other)"` on, say, an auth request and make the
            // output misleading rather than merely coarser.
            const { collection: _dropped, ...rest } = labels;
            key = MetricsRegistry.labelKey(
                "collection" in labels ? { ...rest,
                    collection: "(other)" } : rest
            );
        }

        this.requests.set(key, (this.requests.get(key) ?? 0) + 1);

        let hist = this.latency.get(key);
        if (!hist) {
            hist = { counts: new Array(LATENCY_BUCKETS_MS.length + 1).fill(0),
sum: 0,
total: 0 };
            this.latency.set(key, hist);
        }
        hist.sum += durationMs;
        hist.total += 1;
        let bucket = LATENCY_BUCKETS_MS.findIndex(upper => durationMs <= upper);
        if (bucket === -1) bucket = LATENCY_BUCKETS_MS.length;
        hist.counts[bucket] += 1;
    }

    /**
     * Requests and errors since this process started, summed per recorded
     * surface. Read by the history sampler to compute per-minute deltas; the
     * surfaces it does not record (`admin`, `meta`, `other`) are left out.
     */
    requestTotalsBySurface(): SurfaceTotals {
        const totals: SurfaceTotals = {};
        for (const [key, count] of this.requests) {
            const labels = MetricsRegistry.parseLabels(key);
            const surface = labels.surface;
            if (!isRecordedSurface(surface)) continue;
            const entry = totals[surface] ?? { requests: 0, errors: 0 };
            entry.requests += count;
            if (isErrorStatus(labels.status)) entry.errors += count;
            totals[surface] = entry;
        }
        return totals;
    }

    incrementCounter(name: string, labels: Record<string, string> = {}, by = 1): void {
        const key = MetricsRegistry.namedKey(name, labels);
        // Capped for the same reason request series are: whatever calls this
        // next may well pass something request-derived.
        if (!this.counters.has(key) && this.counters.size >= MAX_SERIES) return;
        this.counters.set(key, (this.counters.get(key) ?? 0) + by);
    }

    /** Set a counter whose running total is kept elsewhere. See {@link onRender}. */
    setCounter(name: string, value: number, labels: Record<string, string> = {}): void {
        const key = MetricsRegistry.namedKey(name, labels);
        if (!this.counters.has(key) && this.counters.size >= MAX_SERIES) return;
        this.counters.set(key, value);
    }

    setGauge(name: string, value: number, labels: Record<string, string> = {}): void {
        const key = MetricsRegistry.namedKey(name, labels);
        if (!this.gauges.has(key) && this.gauges.size >= MAX_SERIES) return;
        this.gauges.set(key, value);
    }

    /**
     * Record one observation in a named histogram. `buckets` are its upper
     * bounds, fixed by the first observation of the series.
     */
    observe(name: string, value: number, labels: Record<string, string> = {}, buckets: readonly number[] = LATENCY_BUCKETS_MS): void {
        const key = MetricsRegistry.namedKey(name, labels);
        let hist = this.histograms.get(key);
        if (!hist) {
            if (this.histograms.size >= MAX_SERIES) return;
            hist = { buckets, counts: new Array(buckets.length + 1).fill(0), sum: 0, total: 0 };
            this.histograms.set(key, hist);
        }
        hist.sum += value;
        hist.total += 1;
        let bucket = hist.buckets.findIndex(upper => value <= upper);
        if (bucket === -1) bucket = hist.buckets.length;
        hist.counts[bucket] += 1;
    }

    /**
     * Run `read` before each render, to set numbers another part of the process
     * keeps. Nothing is paid between scrapes.
     */
    onRender(read: () => void): void {
        this.renderHooks.push(read);
    }

    /** Prometheus escaping: backslash, quote and newline, in that order. */
    private static formatLabels(labels: Record<string, string>, extra?: Record<string, string>): string {
        const all = { ...labels,
...extra };
        const entries = Object.entries(all).filter(([, v]) => v !== undefined && v !== "");
        if (entries.length === 0) return "";
        const body = entries
            .map(([k, v]) => `${k}="${String(v).replace(/\\/g, "\\\\").replace(/"/g, "\\\"").replace(/\n/g, "\\n")}"`)
            .join(",");
        return `{${body}}`;
    }

    /** Group `name -> [[labelKey, value]]` for one-HELP-per-metric rendering. */
    private static group(source: Map<string, number>): Map<string, [string, number][]> {
        const grouped = new Map<string, [string, number][]>();
        for (const [key, value] of source) {
            const [name, labelKey] = MetricsRegistry.splitNamedKey(key);
            const list = grouped.get(name) ?? [];
            list.push([labelKey, value]);
            grouped.set(name, list);
        }
        return grouped;
    }

    render(): string {
        for (const read of this.renderHooks) read();

        const lines: string[] = [];

        lines.push("# HELP corabase_uptime_seconds Seconds since this runtime started.");
        lines.push("# TYPE corabase_uptime_seconds gauge");
        lines.push(`corabase_uptime_seconds ${((Date.now() - this.startedAt) / 1000).toFixed(0)}`);

        lines.push("# HELP corabase_requests_total Requests handled, by surface, method and status.");
        lines.push("# TYPE corabase_requests_total counter");
        for (const [key, value] of this.requests) {
            lines.push(`corabase_requests_total${MetricsRegistry.formatLabels(MetricsRegistry.parseLabels(key))} ${value}`);
        }

        lines.push("# HELP corabase_request_duration_ms Request latency in milliseconds.");
        lines.push("# TYPE corabase_request_duration_ms histogram");
        for (const [key, hist] of this.latency) {
            const labels = MetricsRegistry.parseLabels(key);
            let cumulative = 0;
            for (let i = 0; i < LATENCY_BUCKETS_MS.length; i++) {
                cumulative += hist.counts[i];
                lines.push(
                    `corabase_request_duration_ms_bucket${MetricsRegistry.formatLabels(labels, { le: String(LATENCY_BUCKETS_MS[i]) })} ${cumulative}`
                );
            }
            cumulative += hist.counts[LATENCY_BUCKETS_MS.length];
            lines.push(`corabase_request_duration_ms_bucket${MetricsRegistry.formatLabels(labels, { le: "+Inf" })} ${cumulative}`);
            lines.push(`corabase_request_duration_ms_sum${MetricsRegistry.formatLabels(labels)} ${hist.sum.toFixed(3)}`);
            lines.push(`corabase_request_duration_ms_count${MetricsRegistry.formatLabels(labels)} ${hist.total}`);
        }

        const histogramNames = new Map<string, [string, NamedHistogramState][]>();
        for (const [key, hist] of this.histograms) {
            const [name, labelKey] = MetricsRegistry.splitNamedKey(key);
            const list = histogramNames.get(name) ?? [];
            list.push([labelKey, hist]);
            histogramNames.set(name, list);
        }
        for (const [name, entries] of histogramNames) {
            lines.push(`# TYPE ${name} histogram`);
            for (const [labelKey, hist] of entries) {
                const labels = MetricsRegistry.parseLabels(labelKey);
                let cumulative = 0;
                for (let i = 0; i < hist.buckets.length; i++) {
                    cumulative += hist.counts[i];
                    lines.push(`${name}_bucket${MetricsRegistry.formatLabels(labels, { le: String(hist.buckets[i]) })} ${cumulative}`);
                }
                cumulative += hist.counts[hist.buckets.length];
                lines.push(`${name}_bucket${MetricsRegistry.formatLabels(labels, { le: "+Inf" })} ${cumulative}`);
                lines.push(`${name}_sum${MetricsRegistry.formatLabels(labels)} ${hist.sum.toFixed(3)}`);
                lines.push(`${name}_count${MetricsRegistry.formatLabels(labels)} ${hist.total}`);
            }
        }

        for (const [name, entries] of MetricsRegistry.group(this.counters)) {
            lines.push(`# TYPE ${name} counter`);
            for (const [labelKey, value] of entries) {
                lines.push(`${name}${MetricsRegistry.formatLabels(MetricsRegistry.parseLabels(labelKey))} ${value}`);
            }
        }

        for (const [name, entries] of MetricsRegistry.group(this.gauges)) {
            lines.push(`# TYPE ${name} gauge`);
            for (const [labelKey, value] of entries) {
                lines.push(`${name}${MetricsRegistry.formatLabels(MetricsRegistry.parseLabels(labelKey))} ${value}`);
            }
        }

        const memory = process.memoryUsage();
        lines.push("# TYPE corabase_process_heap_bytes gauge");
        lines.push(`corabase_process_heap_bytes ${memory.heapUsed}`);
        lines.push("# TYPE corabase_process_rss_bytes gauge");
        lines.push(`corabase_process_rss_bytes ${memory.rss}`);

        // A self-hosted scraper's dashboards and alerts may still name the
        // pre-rename `rebase_*` series. CORABASE_METRICS_LEGACY_NAMES=true
        // repeats every `corabase_*` family under its old name, in the same
        // order, so each family stays contiguous as the text format requires.
        if (legacyMetricNames()) {
            const legacy = lines
                .filter((line) => LEGACY_COPY.test(line))
                .map((line) => line.replace(LEGACY_COPY, "$1rebase_"));
            lines.push(...legacy);
        }
        return lines.join("\n") + "\n";
    }
}

/**
 * Classify a path into the surface that served it.
 *
 * Path *shape*, never the full path: a label per entity id would create an
 * unbounded set of time series, which is the classic way to take down a
 * Prometheus. Collection slugs are bounded by the schema, so those are safe and
 * genuinely useful.
 */
export function classifySurface(pathname: string, basePath = "/api"): {
    surface: MetricSurface;
    collection?: string;
} {
    const prefix = basePath.endsWith("/") ? basePath.slice(0, -1) : basePath;
    // Outside the API entirely — the app's own routes. Distinct from `other`,
    // which now means "under the API, and not a surface we serve": the two
    // answer different questions and only one of them is a bug. "Under" is by
    // segment: `/apidocs` is a page of the app, not an API path.
    if (prefix !== "" && pathname !== prefix && !pathname.startsWith(`${prefix}/`)) {
        return { surface: "app" };
    }

    const rest = pathname.slice(prefix.length).replace(/^\/+/, "");
    const [head, second] = rest.split("/");

    switch (head) {
        case "data":
            return { surface: "data",
collection: second || undefined };
        case "auth":
            return { surface: "auth" };
        case "storage":
            return { surface: "storage" };
        case "functions":
            return { surface: "functions",
collection: second || undefined };
        case "admin":
            return { surface: "admin" };
        case "meta":
            return { surface: "meta" };
        // `GET /schema/tables` belongs to the meta surface, mounted beside it.
        case "schema":
            return { surface: second === "tables" ? "meta" : "other" };
        default:
            return { surface: "other" };
    }
}

export interface MetricsHandle {
    registry: MetricsRegistry;
    middleware: MiddlewareHandler<HonoEnv>;
    /**
     * Restrict the `collection` label to names that actually exist.
     *
     * Called once the collections are known — the middleware has to be installed
     * before them, since it must wrap every request. Until it is called, and for
     * any name not in the set, the label is dropped: a path segment is attacker-
     * controlled, and one series per value invented is unbounded memory.
     */
    setKnownCollections(slugs: Iterable<string>): void;
}

/**
 * Build the request-timing middleware and the registry it feeds.
 *
 * Timing wraps `next()` in a `finally`, so a request that throws is still
 * counted — an endpoint that only ever fails would otherwise be invisible in
 * exactly the situation the metrics exist for.
 */
export function createMetricsMiddleware(basePath = "/api"): MetricsHandle {
    const registry = new MetricsRegistry();
    let known: Set<string> | undefined;

    const middleware: MiddlewareHandler<HonoEnv> = async (c, next) => {
        const started = performance.now();
        const pathname = new URL(c.req.url).pathname;
        // Checked before anything is recorded, and it still calls `next()`:
        // this decides whether the request COUNTS, never whether it is served.
        if (isUncountedPath(pathname)) return next();
        // An uptime monitor or a marked platform check: served, and counted
        // apart, so it neither reads as activity (a sleeping project would
        // never sleep) nor lands in the request total — see `./probes.ts`.
        const probe = classifyProbe(name => c.req.header(name));
        if (probe) {
            try {
                await next();
            } finally {
                registry.incrementCounter(PROBE_REQUESTS_METRIC, {
                    ...probe,
                    status: String(c.res?.status ?? 0)
                });
            }
            return;
        }
        const { surface, collection } = classifySurface(pathname, basePath);

        try {
            await next();
        } finally {
            const duration = performance.now() - started;
            const labels: Record<string, string> = {
                surface,
                method: c.req.method,
                status: String(c.res?.status ?? 0)
            };
            // Only a name the schema knows about becomes a label. A request for
            // `/api/data/<random>` is a 404, and recording it by name would let
            // anyone mint unlimited time series just by sending requests.
            if (collection && known?.has(collection)) labels.collection = collection;
            registry.recordRequest(labels, duration);
        }
    };

    return {
        registry,
        middleware,
        setKnownCollections(slugs: Iterable<string>) {
            known = new Set(slugs);
        }
    };
}

/**
 * Mount the scrape endpoint.
 *
 * When a token is configured it is required, and compared in constant time — a
 * timing oracle on a metrics token is a small thing, but it is free to avoid.
 */
export function createMetricsRoutes(
    registry: MetricsRegistry,
    token?: string,
    /**
     * Reads a stored series. Absent when the deployment keeps no history — a
     * driver with no SQL admin, or a role that does not provision — and the
     * route then answers 501 rather than pretending an empty chart is a quiet
     * period.
     */
    history?: (series: MetricSeries, sinceMinutes: number) => Promise<SeriesPoint[]>,
    /**
     * Reads several stored series at once, bucketed. Absent under the same
     * conditions as `history`, with the same 501.
     */
    historyBatch?: (series: MetricSeries[], minutes: number, bucket: HistoryBucket) => Promise<Record<string, SeriesPoint[]>>
): Hono<HonoEnv> {
    const router = new Hono<HonoEnv>();

    const authorized = (c: { req: { header(name: string): string | undefined } }): boolean => {
        if (!token) return true;
        const provided = extractBearerToken(c.req.header("authorization")) ?? "";
        return Boolean(provided) && safeCompare(provided, token);
    };

    router.get("/", (c) => {
        if (!authorized(c)) return c.text("Unauthorized", 401);
        return c.text(registry.render(), 200, {
            "Content-Type": "text/plain; version=0.0.4; charset=utf-8"
        });
    });

    /**
     * Several series over a window, bucketed in SQL.
     *
     * Registered before `/history` only for readability; Hono matches the
     * exact path either way. The overview reads ten series at once, and a
     * week at one-minute resolution is 10,080 points a series — so the window
     * is bucketed where the rows are, not in the browser.
     */
    router.get("/history/batch", async (c) => {
        if (!authorized(c)) return c.text("Unauthorized", 401);
        if (!historyBatch) {
            return c.json({
                error: "history_unavailable",
                message: "This deployment stores no metrics history. It needs a SQL driver and a role that provisions schema."
            }, 501);
        }

        const names = (c.req.query("series") ?? "").split(",").map(s => s.trim()).filter(Boolean);
        if (names.length === 0 || names.length > MAX_BATCH_SERIES) {
            return c.json({
                error: "invalid_series",
                message: `Name between 1 and ${MAX_BATCH_SERIES} series, comma-separated.`
            }, 400);
        }
        const series: MetricSeries[] = [];
        for (const name of names) {
            const known = METRIC_SERIES.find(s => s === name);
            if (!known) {
                return c.json({
                    error: "unknown_series",
                    message: `Unknown series "${name}". Available: ${METRIC_SERIES.join(", ")}.`
                }, 400);
            }
            series.push(known);
        }

        const minutesRaw = c.req.query("minutes") ?? "60";
        const minutes = Number(minutesRaw);
        if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_HISTORY_MINUTES) {
            return c.json({
                error: "invalid_minutes",
                message: `minutes must be a whole number from 1 to ${MAX_HISTORY_MINUTES}.`
            }, 400);
        }

        const bucketRaw = Number(c.req.query("bucket") ?? "1");
        const bucket = HISTORY_BUCKETS.find(b => b === bucketRaw);
        if (bucket === undefined) {
            return c.json({
                error: "invalid_bucket",
                message: `bucket must be one of ${HISTORY_BUCKETS.join(", ")} (minutes).`
            }, 400);
        }

        return c.json({ minutes, bucket, series: await historyBatch(series, minutes, bucket) });
    });

    /**
     * The same numbers, over time.
     *
     * Deliberately part of the runtime rather than of any console: a
     * self-hosted deployment gets the same history from the same URL, and
     * nothing here depends on a cluster or a cloud monitoring product.
     */
    router.get("/history", async (c) => {
        if (!authorized(c)) return c.text("Unauthorized", 401);
        if (!history) {
            return c.json({
                error: "history_unavailable",
                message: "This deployment stores no metrics history. It needs a SQL driver and a role that provisions schema."
            }, 501);
        }

        const series = c.req.query("series") as MetricSeries | undefined;
        if (!series || !METRIC_SERIES.includes(series)) {
            return c.json({
                error: "unknown_series",
                message: `Unknown series. Available: ${METRIC_SERIES.join(", ")}.`
            }, 400);
        }

        // Bounded rather than defaulted-and-forgotten: an unbounded window on a
        // per-minute table is a full scan, and nothing draws a year.
        const raw = Number(c.req.query("minutes") ?? 60);
        const minutes = Number.isFinite(raw) ? Math.min(Math.max(Math.round(raw), 1), 20_160) : 60;

        return c.json({ series, minutes, points: await history(series, minutes) });
    });

    return router;
}
