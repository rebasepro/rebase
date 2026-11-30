/**
 * `corabase cloud logs --runtime`: what the running app prints, once or followed.
 *
 * The control plane's `runtime-logs` route reads every pod behind the project
 * (or behind one backend preview, with `?preview=`) and answers a poll, not a
 * stream: its SDK transport buffers the whole body, so there is nothing to hold
 * open. A follow is therefore a loop of polls, each asking only for what came
 * after the newest line already printed. Everything below is about making that
 * loop print each line exactly once, survive what happens to pods while it
 * runs, and stop cleanly.
 *
 * - **Cursor.** The next poll starts from the newest line's own timestamp —
 *   the kubelet's clock, never ours, so a skewed laptop cannot open a gap. It
 *   asks from one millisecond earlier, because the control plane compares at
 *   millisecond precision while Kubernetes writes nanoseconds: two lines in the
 *   same millisecond would otherwise lose the second. The lines that overlap
 *   are dropped here by identity ({@link FollowCursor}).
 * - **Restarts.** A container that crashes and comes back between two polls
 *   starts a fresh log; its last lines, usually the reason, are only in the
 *   previous instance. The route reports each pod's restart count; when it
 *   rises, the follower reads that instance once and prints its tail.
 * - **Pods coming and going** (a rolling deploy, a scale-down) are announced,
 *   and "no pods" is a state to wait through, not an error.
 * - **Network blips** back off and retry from the same cursor, so nothing in
 *   between is lost while the pod keeps its log. A refusal (401, 403, 404)
 *   ends the follow — it will say the same next time.
 * - **Ctrl-C** ends the follow and exits 0: stopping a tail is how it is used.
 */
import chalk from "chalk";
import { fail, type CloudClient } from "./context";
import { isErrorLine, parseLogLine, parseSince, SERVER_MAX_TAIL_LINES, type RuntimeLogsPod } from "./debug";

/** The control-plane function this module reads. */
export const RUNTIME_LOGS_FUNCTION = "runtime-logs";

/** How often a follow polls. The console polls at the same rate. */
export const FOLLOW_INTERVAL_MS = 2_000;
/** The longest a follow waits between retries of a failed poll. */
export const MAX_BACKOFF_MS = 30_000;
/** A poll with no answer by then is treated as a dropped connection. */
export const POLL_TIMEOUT_MS = 30_000;

/** What one request asks the route for. `sinceTime` and `sinceSeconds` are exclusive. */
export interface RuntimeLogsQuery {
    sinceSeconds?: number;
    /** RFC3339. */
    sinceTime?: string;
    tailLines?: number;
    previous?: boolean;
    /** One backend preview's pod instead of production's. */
    preview?: string;
}

export interface RuntimeLogsPodState extends RuntimeLogsPod {
    /** The container's restart count. Absent from control planes before it was reported; null when unknown. */
    restarts?: number | null;
}

/** The route's answer, read defensively: every field may be missing on an older control plane. */
export interface RuntimeLogsPage {
    logs?: string;
    pods?: RuntimeLogsPodState[];
    ordering?: string;
    truncated?: boolean;
    previous?: boolean;
    /** Echoed by control planes that understand `?preview=`. */
    preview?: string | null;
    nextSinceTime?: string | null;
    state?: "ok" | "no_pods" | "error" | string;
    message?: string | null;
}

/** The request path for a query: `<projectId>?…`. Timestamps are always asked for — the cursor is built from them. */
export function runtimeLogsPath(projectId: string, q: RuntimeLogsQuery): string {
    const params = new URLSearchParams();
    if (q.sinceTime !== undefined) params.set("sinceTime", q.sinceTime);
    else if (q.sinceSeconds !== undefined) params.set("sinceSeconds", String(q.sinceSeconds));
    if (q.tailLines !== undefined) params.set("tailLines", String(q.tailLines));
    if (q.previous) params.set("previous", "true");
    if (q.preview !== undefined) params.set("preview", q.preview);
    params.set("timestamps", "true");
    return `${projectId}?${params.toString()}`;
}

/**
 * Read one page, refusing to pass off production's log as a preview's.
 *
 * A control plane from before `?preview=` ignores the parameter and answers with
 * production's pods. It does not echo `preview`, and that silence is the tell.
 */
export async function fetchRuntimeLogsPage(client: CloudClient, projectId: string, q: RuntimeLogsQuery): Promise<RuntimeLogsPage> {
    const page = await client.functions.invoke<RuntimeLogsPage>(RUNTIME_LOGS_FUNCTION, undefined, {
        method: "GET",
        path: runtimeLogsPath(projectId, q)
    });
    if (q.preview !== undefined && page?.preview !== q.preview) {
        fail(
            "This control plane cannot read a preview's runtime log yet; it would have answered with production's.",
            `\`corabase cloud logs --preview ${q.preview}\` (without --runtime) shows the preview's build log.`,
            "preview_runtime_unavailable"
        );
    }
    return page ?? {};
}

/* ═══════════════════════════════════════════════════════════════
   Flags
   ═══════════════════════════════════════════════════════════════ */

/**
 * `--since`: a duration (`30s`, `5m`, `1h`, `2d`) or an RFC3339 instant.
 * Returns null for anything else.
 */
export function parseSinceFlag(input: string): { sinceSeconds: number } | { sinceTime: string } | null {
    const seconds = parseSince(input);
    if (seconds !== null) return { sinceSeconds: seconds };
    // An instant needs at least a date and a time; `Date.parse` alone would
    // take "5" or "May" and invent one.
    if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(input.trim())) {
        const ms = Date.parse(input.trim());
        if (!Number.isNaN(ms)) return { sinceTime: new Date(ms).toISOString() };
    }
    return null;
}

/** Severity, as the console's log explorer reads it. */
export type LogLevel = "error" | "warn" | "info" | "debug" | "unknown";

/** `--level` names a floor: `warn` keeps warnings and errors. */
export const LEVEL_FLOOR: Record<Exclude<LogLevel, "unknown">, number> = { error: 0, warn: 1, info: 2, debug: 3 };

const LEVEL_ALIASES: Record<string, LogLevel> = {
    emerg: "error", alert: "error", crit: "error", critical: "error",
    fatal: "error", error: "error", err: "error", severe: "error",
    warn: "warn", warning: "warn", notice: "warn",
    info: "info", information: "info", log: "info", default: "info",
    debug: "debug", trace: "debug", verbose: "debug", fine: "debug"
};
const LEVEL_KEYS = ["severity", "level", "levelname", "loglevel", "lvl"];
/** A level token at the head of an unstructured line: `ERROR`, `[warn]`, `info:`. */
const BARE_LEVEL = /^[\s[(]*([A-Za-z]{4,7})\b[\s\])]*[:-]?\s/;

function normalizeLevel(value: unknown): LogLevel {
    if (typeof value === "number") {
        // pino/bunyan: 50+ error, 40 warn, 30 info, below that debug.
        if (value >= 50) return "error";
        if (value >= 40) return "warn";
        if (value >= 30) return "info";
        return "debug";
    }
    if (typeof value !== "string") return "unknown";
    return LEVEL_ALIASES[value.trim().toLowerCase()] ?? "unknown";
}

/**
 * A line's severity: the structured field when the payload is a JSON object
 * (a Corabase backend logs `{"severity":"ERROR",…}`), else a level token at the
 * head of the line — the console explorer's rules. A line with neither that
 * `cloud debug errors` would flag (`Error:`, `EACCES`, a refusal) counts as an
 * error, because an unstructured stack trace is exactly what `--level error`
 * is run to find.
 */
export function lineLevel(text: string): LogLevel {
    const body = text.trim();
    const structured = parseStructured(body);
    if (structured && structured.level !== "unknown") return structured.level;
    const bare = BARE_LEVEL.exec(body);
    const level = bare ? normalizeLevel(bare[1]) : "unknown";
    if (level !== "unknown") return level;
    // `TypeError: …`, `UnhandledPromiseRejection…Exception: …` — the head of an
    // unstructured stack trace, which `isErrorLine`'s `\bError:` misses when
    // the word is part of a class name.
    return isErrorLine(body) || /^\w*(?:Error|Exception):\s/.test(body) ? "error" : "unknown";
}

/**
 * `--grep`: a case-insensitive substring of the whole line (timestamp and pod
 * included, as in the console), or a regular expression written `/re/flags`.
 */
export function grepMatcher(pattern: string): (line: string) => boolean {
    const re = /^\/(.+)\/([a-z]*)$/.exec(pattern);
    if (re) {
        let compiled: RegExp;
        try {
            compiled = new RegExp(re[1], re[2].replace(/[gy]/g, ""));
        } catch (e) {
            fail(`--grep ${pattern} is not a valid regular expression: ${e instanceof Error ? e.message : String(e)}`, undefined, "usage");
        }
        return (line) => compiled.test(line);
    }
    const needle = pattern.toLowerCase();
    return (line) => line.toLowerCase().includes(needle);
}

/** Read `--level`, refusing anything that is not a level. */
export function parseLevelFlag(value: string): Exclude<LogLevel, "unknown"> {
    const level = value.trim().toLowerCase();
    if (level === "error" || level === "warn" || level === "info" || level === "debug") return level;
    if (level === "warning") return "warn";
    fail(`--level must be error, warn, info or debug; received "${value}".`, undefined, "usage");
}

/** One printed line, parsed. */
export interface LogRecord {
    /** The kubelet's RFC3339(Nano) timestamp, or null when the line carried none. */
    ts: string | null;
    pod: string | null;
    text: string;
    /** The line exactly as the control plane rendered it. */
    raw: string;
}

export function parseRecords(logs: string | undefined): LogRecord[] {
    if (!logs) return [];
    const out: LogRecord[] = [];
    for (const raw of logs.split("\n")) {
        if (raw === "") continue;
        const { ts, pod, text } = parseLogLine(raw);
        out.push({ ts, pod, text, raw });
    }
    return out;
}

/** The lines `--grep` and `--level` keep. Both unset keeps everything. */
export function recordFilter(opts: { grep?: string; level?: Exclude<LogLevel, "unknown"> }): (rec: LogRecord) => boolean {
    const grep = opts.grep !== undefined && opts.grep !== "" ? grepMatcher(opts.grep) : null;
    const floor = opts.level !== undefined ? LEVEL_FLOOR[opts.level] : null;
    return (rec) => {
        if (grep && !grep(rec.raw)) return false;
        if (floor !== null) {
            const level = lineLevel(rec.text);
            if (level === "unknown" || LEVEL_FLOOR[level] > floor) return false;
        }
        return true;
    };
}

/* ═══════════════════════════════════════════════════════════════
   Filter, then tail
   ═══════════════════════════════════════════════════════════════ */

/**
 * How many lines per pod the control plane returns when no `tailLines` is
 * sent (`DEFAULT_TAIL_LINES` in `saas/backend/functions/runtime-logs.ts`). A
 * filtered read with no `--tail` keeps this many matches per pod, so it shows
 * as much as an unfiltered one would.
 */
export const SERVER_DEFAULT_TAIL_LINES = 500;

/**
 * The newest `tail` records of each pod, in their original order. Lines with
 * no pod prefix count as one pod of their own.
 */
export function tailPerPod(records: LogRecord[], tail: number): LogRecord[] {
    const seen = new Map<string | null, number>();
    const keep = new Array<boolean>(records.length).fill(false);
    for (let i = records.length - 1; i >= 0; i--) {
        const pod = records[i].pod;
        const n = seen.get(pod) ?? 0;
        if (n >= tail) continue;
        seen.set(pod, n + 1);
        keep[i] = true;
    }
    return records.filter((_, i) => keep[i]);
}

/** One pod of a filtered read: `lines` is what this answer holds from it. */
export interface FilteredPod extends RuntimeLogsPodState {
    /** Lines read from the control plane and searched. */
    scannedLines: number;
    /** Of those, the lines `--grep` and `--level` kept. */
    matchedLines: number;
    /** The search did not reach back to the start of the window (or of the log). */
    scanCapped: boolean;
}

/** What a filtered read searched, found and kept. */
export interface FilteredRead {
    /** The newest `tail` matches per pod. */
    records: LogRecord[];
    pods: FilteredPod[];
    scannedLines: number;
    matchedLines: number;
    returnedLines: number;
    /** Some line in the window was not searched: a pod filled the line ceiling, or a byte budget cut it. */
    scanCapped: boolean;
    /** Says what was not searched, when `scanCapped`. */
    note: string | null;
}

/**
 * Apply `--grep`/`--level` to everything a page holds, then keep the newest
 * `tail` matches per pod.
 *
 * The control plane cannot filter: it tails each pod's log and answers with
 * that. So a filtered read asks it for as many lines as it gives
 * ({@link SERVER_MAX_TAIL_LINES}) and does both steps here. Tailing first and
 * filtering after — what this used to do — searched only the newest `tail`
 * lines, so `--since 6h --tail 40 --grep X` found nothing where `--tail 2000`
 * found X two hours back.
 *
 * Whatever the server did not return could not be searched, and that is said
 * rather than passed off as "no match": a pod that returned the full
 * `scanLimit` lines has older lines in the window, and a pod (or the page)
 * the server marked truncated was cut by a byte budget.
 */
export function filterThenTail(
    page: RuntimeLogsPage,
    filter: (rec: LogRecord) => boolean,
    tail: number,
    scanLimit: number = SERVER_MAX_TAIL_LINES
): FilteredRead {
    const all = parseRecords(page.logs);
    const matched = all.filter(filter);
    const records = tailPerPod(matched, tail);

    const count = (recs: LogRecord[], pod: string): number => recs.reduce((n, r) => n + (r.pod === pod ? 1 : 0), 0);
    const pods: FilteredPod[] = (page.pods ?? []).map((p) => {
        // The server's own count, or what came back for a server that sent none.
        const scannedLines = typeof p.lines === "number" ? p.lines : count(all, p.pod);
        const scanCapped = p.state === "ok" && (p.truncated === true || scannedLines >= scanLimit);
        return {
            ...p,
            lines: count(records, p.pod),
            scannedLines,
            matchedLines: count(matched, p.pod),
            scanCapped
        };
    });
    // A page that names no pods but holds lines: count them as one.
    const onlyLines = pods.length === 0 && all.length >= scanLimit;

    const capped = pods.filter((p) => p.scanCapped);
    const scanCapped = capped.length > 0 || page.truncated === true || onlyLines;
    let note: string | null = null;
    if (scanCapped) {
        const reach = capped
            .map((p) => {
                const first = all.find((r) => r.pod === p.pod && r.ts !== null)?.ts ?? null;
                return first ? `${p.pod} from ${first}` : p.pod;
            })
            .join(", ");
        note =
            `Only the newest lines the control plane returns were searched (at most ${scanLimit} per pod` +
            `${page.truncated || capped.some((p) => p.truncated) ? ", less where a byte budget cut a pod" : ""})` +
            `${reach ? `: ${reach}` : ""}. Older lines in the window were not searched, so older matches may exist.`;
    }

    return {
        records,
        pods,
        scannedLines: all.length,
        matchedLines: matched.length,
        returnedLines: records.length,
        scanCapped,
        note
    };
}

/* ═══════════════════════════════════════════════════════════════
   Cursor
   ═══════════════════════════════════════════════════════════════ */

function msOf(ts: string | null): number | null {
    if (ts === null) return null;
    const ms = Date.parse(ts);
    return Number.isNaN(ms) ? null : ms;
}

/**
 * The newest line printed so far, and which lines share its millisecond.
 *
 * Polls overlap by design (see the module docs), so a line can arrive twice.
 * A line older than the cursor was printed by an earlier poll — every pod is
 * read at the same instant, so nothing older can still be on its way. A line
 * in the cursor's own millisecond was printed if it is one of the lines
 * remembered there. A line with no timestamp cannot be placed and is printed:
 * a duplicate is a kinder failure than a lost line.
 */
export class FollowCursor {
    private ms: number | null = null;
    private boundary = new Set<string>();

    /** Keep the lines of one page that have not been printed, and move the cursor past them. */
    admit(records: LogRecord[]): LogRecord[] {
        const prevMs = this.ms;
        const prevBoundary = this.boundary;
        const fresh = records.filter((r) => {
            const ms = msOf(r.ts);
            if (ms === null || prevMs === null) return true;
            if (ms < prevMs) return false;
            return !(ms === prevMs && prevBoundary.has(r.raw));
        });
        let newest = prevMs;
        for (const r of fresh) {
            const ms = msOf(r.ts);
            if (ms !== null && (newest === null || ms > newest)) newest = ms;
        }
        if (newest !== null && newest !== prevMs) {
            this.boundary = new Set(fresh.filter((r) => msOf(r.ts) === newest).map((r) => r.raw));
        } else if (newest !== null) {
            for (const r of fresh) if (msOf(r.ts) === newest) this.boundary.add(r.raw);
        }
        this.ms = newest;
        return fresh;
    }

    /** Where the next poll starts: one millisecond before the newest line, or null before any. */
    sinceTime(): string | null {
        return this.ms === null ? null : new Date(this.ms - 1).toISOString();
    }
}

/** Order lines by timestamp, keeping each pod's order among equals (`sort` is stable). */
function byTime(records: LogRecord[]): LogRecord[] {
    if (!records.every((r) => msOf(r.ts) !== null)) return records;
    return [...records].sort((a, b) => (msOf(a.ts) as number) - (msOf(b.ts) as number));
}

/* ═══════════════════════════════════════════════════════════════
   Follow
   ═══════════════════════════════════════════════════════════════ */

/** Something a follower says besides a log line. */
export type FollowEvent =
    | { event: "no_pods"; message: string }
    | { event: "pod_added"; pod: string }
    | { event: "pod_removed"; pod: string }
    | { event: "pod_state"; pod: string; state: string; message: string | null }
    | { event: "pod_restarted"; pod: string; restarts: number; missed: number }
    | { event: "truncated"; message: string }
    | { event: "server_error"; message: string }
    | { event: "reconnecting"; message: string; retryInMs: number }
    | { event: "reconnected" };

export interface FollowSink {
    /** `pods`: how many pods the poll that read the line saw, to say which one wrote it when there are several. */
    line(rec: LogRecord, ctx: { pods: number }): void;
    event(e: FollowEvent): void;
}

export interface FollowDeps {
    fetch(q: RuntimeLogsQuery): Promise<RuntimeLogsPage>;
    /** Resolves after `ms`, or as soon as `signal` aborts. */
    sleep(ms: number, signal: AbortSignal): Promise<void>;
    signal: AbortSignal;
    sink: FollowSink;
    /** A monotonic clock, in milliseconds. */
    now(): number;
    /** Whether a failed poll is worth retrying. */
    isTransient(e: unknown): boolean;
    intervalMs?: number;
    pollTimeoutMs?: number;
}

export interface FollowOptions {
    /** The first poll, as the flags asked for it. */
    initial: RuntimeLogsQuery;
    filter: (rec: LogRecord) => boolean;
    /**
     * Filtered: how many matches per pod the first poll prints. The first poll
     * then asks for as many lines as the control plane returns, so the filter
     * searches the whole window rather than its newest `--tail` lines.
     */
    initialTail?: number;
}

class PollTimeout extends Error {
    constructor(ms: number) {
        super(`no answer within ${Math.round(ms / 1000)}s`);
    }
}

/** Resolve with `p`, or reject when `ms` passes or `signal` aborts (resolving undefined then). */
function bounded<T>(p: Promise<T>, ms: number, signal: AbortSignal): Promise<T | undefined> {
    return new Promise<T | undefined>((resolve, reject) => {
        const timer = setTimeout(() => reject(new PollTimeout(ms)), ms);
        const onAbort = (): void => {
            clearTimeout(timer);
            resolve(undefined);
        };
        signal.addEventListener("abort", onAbort, { once: true });
        p.then(
            (v) => {
                clearTimeout(timer);
                signal.removeEventListener("abort", onAbort);
                resolve(v);
            },
            (e: unknown) => {
                clearTimeout(timer);
                signal.removeEventListener("abort", onAbort);
                reject(e);
            }
        );
    });
}

/** The delay before retry `attempt` (1-based): 2s, 4s, 8s, 16s, then 30s. */
export function backoffMs(attempt: number, base = FOLLOW_INTERVAL_MS): number {
    return Math.min(MAX_BACKOFF_MS, base * 2 ** Math.max(0, attempt - 1));
}

/**
 * Poll until `deps.signal` aborts. Returns normally then; throws only a
 * failure that is not worth retrying (the caller reports it).
 */
export async function followRuntimeLogs(deps: FollowDeps, opts: FollowOptions): Promise<void> {
    const interval = deps.intervalMs ?? FOLLOW_INTERVAL_MS;
    const timeoutMs = deps.pollTimeoutMs ?? POLL_TIMEOUT_MS;
    const { signal, sink } = deps;
    const cursor = new FollowCursor();

    /** Pod name → last state and restart count seen. Null until the first answer with pods. */
    let known: Map<string, { state: string; restarts: number | null }> | null = null;
    let waitingForPods = false;
    let failures = 0;
    let lastServerError: string | null = null;
    let first = true;
    /** When the last poll was sent, for the cursor-less window. */
    let lastSentAt: number | null = null;

    const nextQuery = (): RuntimeLogsQuery => {
        if (first) return opts.initial;
        const base: RuntimeLogsQuery = {
            // As wide as the route allows: a chatty app writes more than the
            // default 500 lines in two seconds, and the window is only as old
            // as the last line printed anyway.
            tailLines: SERVER_MAX_TAIL_LINES,
            preview: opts.initial.preview
        };
        const since = cursor.sinceTime();
        if (since !== null) return { ...base, sinceTime: since };
        // Nothing timestamped printed yet. Everything up to the last poll was
        // read and was empty, so ask for the time since then — a duration,
        // measured on our clock and applied on the kubelet's, so their skew
        // does not matter. One second more, for the rounding.
        if (lastSentAt !== null) {
            return { ...base, sinceSeconds: Math.max(1, Math.ceil((deps.now() - lastSentAt) / 1000) + 1) };
        }
        return opts.initial;
    };

    while (!signal.aborted) {
        const q = nextQuery();
        const sentAt = deps.now();
        let page: RuntimeLogsPage | undefined;
        try {
            page = await bounded(deps.fetch(q), timeoutMs, signal);
        } catch (e) {
            if (!(e instanceof PollTimeout) && !deps.isTransient(e)) throw e;
            failures += 1;
            const retryInMs = backoffMs(failures, interval);
            sink.event({ event: "reconnecting", message: e instanceof Error ? e.message : String(e), retryInMs });
            await deps.sleep(retryInMs, signal);
            continue;
        }
        if (signal.aborted || page === undefined) break;
        if (failures > 0) sink.event({ event: "reconnected" });
        failures = 0;
        first = false;
        lastSentAt = sentAt;

        if (page.state === "no_pods") {
            if (!waitingForPods) sink.event({ event: "no_pods", message: page.message ?? "No pods are running for this project." });
            waitingForPods = true;
            if (known) for (const pod of known.keys()) sink.event({ event: "pod_removed", pod });
            known = new Map();
            await deps.sleep(interval, signal);
            continue;
        }
        if (page.state === "error") {
            const message = page.message ?? "The control plane could not read the logs.";
            if (message !== lastServerError) sink.event({ event: "server_error", message });
            lastServerError = message;
            failures += 1;
            await deps.sleep(backoffMs(failures, interval), signal);
            continue;
        }
        lastServerError = null;
        waitingForPods = false;

        const pods = page.pods ?? [];
        const restarted: Array<{ pod: string; restarts: number; missed: number }> = [];
        const next = new Map<string, { state: string; restarts: number | null }>();
        for (const p of pods) {
            const restarts = typeof p.restarts === "number" ? p.restarts : null;
            const before = known?.get(p.pod);
            next.set(p.pod, { state: p.state, restarts });
            if (known && !before) sink.event({ event: "pod_added", pod: p.pod });
            // A state worth saying out loud: the first time a pod is seen in
            // it, and each time it changes. Never on every poll.
            if ((before?.state ?? "ok") !== p.state && p.state !== "ok") {
                sink.event({ event: "pod_state", pod: p.pod, state: p.state, message: p.message ?? null });
            } else if (before && before.state !== "ok" && p.state === "ok") {
                sink.event({ event: "pod_state", pod: p.pod, state: "ok", message: null });
            }
            if (before && before.restarts !== null && restarts !== null && restarts > before.restarts) {
                restarted.push({ pod: p.pod, restarts, missed: restarts - before.restarts - 1 });
            }
        }
        if (known) for (const pod of known.keys()) if (!next.has(pod)) sink.event({ event: "pod_removed", pod });
        known = next;

        let records = parseRecords(page.logs);

        // The instance that died between the two polls: its tail is the
        // reason, and it is only in `previous`. Read over the same window.
        if (restarted.length > 0) {
            for (const r of restarted) sink.event({ event: "pod_restarted", ...r });
            try {
                const prev = await bounded(deps.fetch({ ...q, previous: true }), timeoutMs, signal);
                const names = new Set(restarted.map((r) => r.pod));
                const tail = parseRecords(prev?.logs).filter((r) => r.pod !== null && names.has(r.pod));
                records = byTime([...tail, ...records]);
            } catch (e) {
                if (!(e instanceof PollTimeout) && !deps.isTransient(e)) throw e;
                // The live log is still worth printing; the dead instance's
                // tail stays readable with --previous.
            }
        }

        const fresh = cursor.admit(records).filter(opts.filter);
        const isFirstPage = q === opts.initial;
        for (const rec of isFirstPage && opts.initialTail !== undefined ? tailPerPod(fresh, opts.initialTail) : fresh) {
            sink.line(rec, { pods: pods.length });
        }

        // A follow poll cut short skipped lines: by a byte budget, or — after
        // the first poll, whose tail is what the flags asked for — by the line
        // limit, which only a burst of more than that many lines reaches.
        const tailCut = q !== opts.initial && q.tailLines !== undefined
            && pods.some((p) => p.state === "ok" && p.lines >= (q.tailLines as number));
        if (page.truncated || pods.some((p) => p.truncated) || tailCut) {
            sink.event({
                event: "truncated",
                message: "More was written than one poll returns; some lines in this window were skipped."
            });
        }

        await deps.sleep(interval, signal);
    }
}

/* ═══════════════════════════════════════════════════════════════
   Output
   ═══════════════════════════════════════════════════════════════ */

/** Colour a line by its severity on a terminal; the text itself is never changed. What `--raw` prints. */
export function paintLine(rec: LogRecord): string {
    return paintFor(lineLevel(rec.text))(rec.raw);
}

function paintFor(level: LogLevel): (s: string) => string {
    if (level === "error") return chalk.red;
    if (level === "warn") return chalk.yellow;
    if (level === "debug") return chalk.gray;
    return (s) => s;
}

/* ═══════════════════════════════════════════════════════════════
   Structured records
   ═══════════════════════════════════════════════════════════════ */

/** Payload keys that carry the human message, in the order they are trusted. */
const MESSAGE_KEYS = ["message", "msg"];
/** Payload keys that carry the event's own time. */
const TIME_KEYS = ["timestamp", "time"];

/**
 * A JSON record a Corabase runtime prints:
 * `{"severity":"INFO","message":"…","timestamp":"…","component":"http",…fields}`.
 */
export interface StructuredLog {
    level: LogLevel;
    /** The severity as the record wrote it (`"WARNING"`), or null when it named none. */
    severity: string | null;
    /** The record's own time, as written, or null. */
    time: string | null;
    component: string | null;
    message: string;
    /** Everything else the record carries, in its order. */
    fields: Record<string, unknown>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A line's payload read as a structured record, or null when it is not a JSON
 * object. The level is read by the same rules as {@link lineLevel}.
 */
export function parseStructured(text: string): StructuredLog | null {
    const body = text.trim();
    if (!body.startsWith("{") || !body.endsWith("}")) return null;
    let parsed: unknown;
    try {
        parsed = JSON.parse(body);
    } catch {
        return null;
    }
    if (!isPlainObject(parsed)) return null;
    const levelKey = LEVEL_KEYS.find((k) => Object.prototype.hasOwnProperty.call(parsed, k));
    const messageKey = MESSAGE_KEYS.find((k) => typeof parsed[k] === "string");
    const timeKey = TIME_KEYS.find((k) => typeof parsed[k] === "string");
    const component = typeof parsed.component === "string" ? parsed.component : null;
    const fields: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(parsed)) {
        if (k === levelKey || k === messageKey || k === timeKey || (k === "component" && component !== null)) continue;
        fields[k] = v;
    }
    const rawLevel = levelKey ? parsed[levelKey] : undefined;
    return {
        level: levelKey ? normalizeLevel(rawLevel) : "unknown",
        severity: typeof rawLevel === "string" ? rawLevel : typeof rawLevel === "number" ? String(rawLevel) : null,
        time: timeKey ? String(parsed[timeKey]) : null,
        component,
        message: messageKey ? String(parsed[messageKey]) : "",
        fields
    };
}

/**
 * A request line's head, `GET /api/x 404 16ms`, and the fields it used up —
 * or null for a record that is not a request. A runtime writes one per request
 * it answers (`message: "request"`); `duration` is what a server's own log
 * buffer calls the latency.
 */
export function requestHead(log: Pick<StructuredLog, "message" | "fields">): { head: string; used: string[] } | null {
    const f = log.fields;
    if (typeof f.method !== "string" || typeof f.path !== "string") return null;
    const used = ["method", "path"];
    const parts = [f.method, f.path];
    if (typeof f.status === "number" || typeof f.status === "string") {
        parts.push(String(f.status));
        used.push("status");
    }
    const latency = typeof f.latencyMs === "number" ? { key: "latencyMs", ms: f.latencyMs }
        : typeof f.duration === "number" ? { key: "duration", ms: f.duration }
            : null;
    if (latency) {
        parts.push(`${latency.ms}ms`);
        used.push(latency.key);
    }
    // The route template says something only when it differs from the path.
    if (f.route === f.path) used.push("route");
    return { head: parts.join(" "), used };
}

/**
 * One field value as `key=value` writes it: bare when it is one word, quoted
 * as JSON when it holds a space, a quote or an `=`, compact JSON when it is
 * an object or a list.
 */
export function formatFieldValue(value: unknown): string {
    if (typeof value === "string") return value !== "" && /^[^\s"=]+$/.test(value) ? value : JSON.stringify(value);
    if (value === null || typeof value === "number" || typeof value === "boolean") return String(value);
    try {
        return JSON.stringify(value) ?? String(value);
    } catch {
        return String(value);
    }
}

/** `key=value …` for every field, leaving out `skip`. */
export function formatFields(fields: Record<string, unknown>, skip: readonly string[] = []): string {
    return Object.entries(fields)
        .filter(([k, v]) => v !== undefined && !skip.includes(k))
        .map(([k, v]) => `${k}=${formatFieldValue(v)}`)
        .join(" ");
}

/**
 * The part of a pod name that tells its replicas apart: `x2k4p` of
 * `rebase-backend-7d9f8c6b5-x2k4p`.
 */
export function podShortName(pod: string): string {
    const at = pod.lastIndexOf("-");
    return at === -1 || at === pod.length - 1 ? pod : pod.slice(at + 1);
}

const LEVEL_LABEL: Record<LogLevel, string> = { error: "ERROR", warn: "WARN ", info: "INFO ", debug: "DEBUG", unknown: "     " };

/**
 * `HH:MM:SS.mmm` in the local zone, with the date in front when it is not
 * today's: a `--since 2d` read spans days.
 */
export function clockTime(iso: string, now: Date = new Date()): string | null {
    const ms = Date.parse(iso);
    if (Number.isNaN(ms)) return null;
    const d = new Date(ms);
    const pad = (n: number, w = 2): string => String(n).padStart(w, "0");
    const clock = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
    const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
    return sameDay ? clock : `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${clock}`;
}

/** A stack trace pulled out of a field, to print under the line rather than inside it. */
function splitStacks(fields: Record<string, unknown>): { fields: Record<string, unknown>; stacks: string[] } {
    const out: Record<string, unknown> = {};
    const stacks: string[] = [];
    for (const [k, v] of Object.entries(fields)) {
        if (k === "stack" && typeof v === "string" && v.includes("\n")) {
            stacks.push(v);
        } else if (isPlainObject(v) && typeof v.stack === "string" && v.stack.includes("\n")) {
            const { stack, ...rest } = v;
            stacks.push(String(stack));
            out[k] = rest;
        } else {
            out[k] = v;
        }
    }
    return { fields: out, stacks };
}

export interface RenderOptions {
    /** Name the pod each line came from: when the read spans several. */
    showPod?: boolean;
    /** Today, for {@link clockTime}. */
    now?: Date;
}

/**
 * One line as a person reads it: a structured record becomes
 * `HH:MM:SS.mmm LEVEL  [component] message  key=value …` — a request
 * `GET /path 404 16ms  requestId=…` — coloured by its level, with the pod's
 * short name after the time when the read spans several pods, and a stack
 * trace on the lines below. A plain-text line is printed as it came.
 */
export function renderLine(rec: LogRecord, opts: RenderOptions = {}): string {
    const log = parseStructured(rec.text);
    if (!log) return paintLine(rec);
    const paint = paintFor(log.level);
    const at = (log.time !== null ? clockTime(log.time, opts.now) : null) ?? (rec.ts !== null ? clockTime(rec.ts, opts.now) : null);
    const request = log.message === "request" || log.message === "" ? requestHead(log) : null;
    const { fields, stacks } = splitStacks(log.fields);
    const rest = formatFields(fields, request?.used ?? []);
    const head = request?.head ?? log.message;
    const parts = [
        at !== null ? chalk.gray(at) : null,
        opts.showPod && rec.pod !== null ? chalk.magenta(podShortName(rec.pod)) : null,
        `${paint(LEVEL_LABEL[log.level])} `,
        log.component !== null ? chalk.cyan(`[${log.component}]`) : null,
        paint(head)
    ].filter((p): p is string => p !== null);
    const line = parts.join(" ") + (rest ? `  ${chalk.gray(rest)}` : "");
    if (stacks.length === 0) return line;
    const below = stacks.flatMap((s) => s.split("\n").map((l) => chalk.gray(`    ${l.trim()}`)));
    return [line, ...below].join("\n");
}

/** The human sentence for an event, or null for one that needs none. */
export function describeEvent(e: FollowEvent, opts: { preview?: string } = {}): string | null {
    const previous = opts.preview !== undefined
        ? `corabase cloud logs --runtime --previous --preview ${opts.preview}`
        : "corabase cloud logs --runtime --previous";
    switch (e.event) {
        case "no_pods":
            return `${e.message} Waiting for one to start…`;
        case "pod_added":
            return `Pod ${e.pod} started.`;
        case "pod_removed":
            return `Pod ${e.pod} is gone.`;
        case "pod_state":
            if (e.state === "ok") return `Pod ${e.pod} is running again.`;
            if (e.state === "not_ready") {
                return `Pod ${e.pod} is not running${e.message ? ` (${e.message})` : ""}. Its crashed instance: \`${previous}\`.`;
            }
            return `Pod ${e.pod}: ${e.state}${e.message ? ` — ${e.message}` : ""}`;
        case "pod_restarted":
            return e.missed > 0
                ? `Pod ${e.pod} restarted ${e.missed + 1} times since the last poll (restart ${e.restarts}); the last instance's final lines follow.`
                : `Pod ${e.pod} restarted (restart ${e.restarts}); the previous instance's final lines follow.`;
        case "truncated":
            return e.message;
        case "server_error":
            return `The control plane could not read the logs: ${e.message} Retrying…`;
        case "reconnecting":
            return `Lost the connection (${e.message}). Retrying in ${Math.round(e.retryInMs / 1000)}s…`;
        case "reconnected":
            return "Reconnected.";
    }
}
