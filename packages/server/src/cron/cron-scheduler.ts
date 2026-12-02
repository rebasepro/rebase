import type {
    CronJobDefinition,
    CronJobStatus,
    CronJobLogEntry,
    CronJobRunState,
    CronJobContext,
    RejectedCronJob
} from "@corabase/types";
import type { CorabaseServerClient } from "@corabase/types";
import { hostname } from "node:os";
import { randomUUID } from "node:crypto";
import type { LoadedCronJob } from "./cron-loader";
import { processTimeZone } from "./process-time-zone";
import type { CronJobRunSummary, CronStore } from "./cron-store";
import { logger, redactSensitiveText, stringifyForLog } from "../utils/logger.js";
import { buildScaleToZeroWarning } from "./scale-to-zero.js";

// ─── Cron expression parser (minimal, no external dependency) ────────
// Supports standard 5-field cron (minute hour dom month dow).
// Returns the next Date after `after` that matches the expression.

/**
 * Expand a single cron field into an ordered array of allowed values.
 * Supports: `*`, `N`, `N-M`, `N/S`, `N-M/S`, `*\/S`, and comma-separated combinations.
 */
function expandCronField(field: string, min: number, max: number): number[] {
    // Whole tokens only. `parseInt` reads a leading number and drops the
    // rest, so `5abc` used to pass as 5 and `*/5x` as every fifth.
    const number = (token: string): number => {
        if (!/^\d+$/.test(token)) {
            throw new Error(`Invalid value "${token}" in cron field "${field}"`);
        }
        return Number(token);
    };
    const range = (token: string): [number, number] => {
        const bounds = token.split("-");
        if (bounds.length !== 2) {
            throw new Error(`Invalid range "${token}" in cron field "${field}"`);
        }
        const [a, b] = bounds.map(number);
        if (a > b) {
            throw new Error(`Range "${token}" in cron field "${field}" runs backwards`);
        }
        return [a, b];
    };
    const results = new Set<number>();
    for (const segment of field.split(",")) {
        const trimmed = segment.trim();
        if (trimmed === "*") {
            for (let i = min; i <= max; i++) results.add(i);
        } else if (trimmed.includes("/")) {
            const parts = trimmed.split("/");
            if (parts.length !== 2) {
                throw new Error(`Invalid step expression "${trimmed}" in cron field "${field}"`);
            }
            const [rangeStr, stepStr] = parts;
            if (!/^\d+$/.test(stepStr) || Number(stepStr) <= 0) {
                throw new Error(`Invalid step value "${stepStr}" in cron field "${field}"`);
            }
            const step = Number(stepStr);
            let start = min;
            let end = max;
            if (rangeStr !== "*") {
                if (rangeStr.includes("-")) {
                    [start, end] = range(rangeStr);
                } else {
                    start = number(rangeStr);
                }
            }
            for (let i = start; i <= end; i += step) results.add(i);
        } else if (trimmed.includes("-")) {
            const [a, b] = range(trimmed);
            for (let i = a; i <= b; i++) results.add(i);
        } else {
            results.add(number(trimmed));
        }
    }
    return [...results].sort((a, b) => a - b);
}

/**
 * Validates a standard 5-field cron expression structurally and semantically.
 * Returns `{ valid: true }` or `{ valid: false, reason: string }`.
 */
export function validateCronExpression(schedule: string): { valid: true } | { valid: false; reason: string } {
    if (!schedule || typeof schedule !== "string") {
        return { valid: false,
reason: "Schedule must be a non-empty string" };
    }
    const parts = schedule.trim().split(/\s+/);
    if (parts.length !== 5) {
        return { valid: false,
reason: `Expected 5 fields, got ${parts.length}` };
    }
    const fieldRanges: [string, number, number][] = [
        ["minute", 0, 59],
        ["hour", 0, 23],
        ["day of month", 1, 31],
        ["month", 1, 12],
        ["day of week", 0, 6]
    ];
    for (let i = 0; i < 5; i++) {
        const [name, min, max] = fieldRanges[i];
        try {
            const values = expandCronField(parts[i], min, max);
            if (values.length === 0) {
                return { valid: false,
reason: `${name} field "${parts[i]}" produces no values` };
            }
            for (const v of values) {
                if (v < min || v > max) {
                    return { valid: false,
reason: `${name} field value ${v} out of range [${min}–${max}]` };
                }
            }
        } catch (err) {
            return { valid: false,
reason: `${name} field: ${err instanceof Error ? err.message : String(err)}` };
        }
    }
    return { valid: true };
}

/** The five cron fields, pre-expanded into the values each one allows. */
interface CronFields {
    minutes: number[];
    hours: number[];
    doms: number[];
    months: number[];
    dows: number[];
    /**
     * Whether a day need only match one of day of month and day of week.
     * Standard cron's rule: when both fields are restricted — neither starts
     * with `*` — a day matching either one matches, so `0 9 1 * 1` fires on
     * every 1st and every Monday. When either starts with `*` (`*\/2`
     * included, as in Vixie cron), a day must match both.
     */
    eitherDay: boolean;
}

/** Expand all five fields of an expression. Throws on invalid expressions. */
function parseCronFields(expression: string): CronFields {
    const parts = expression.trim().split(/\s+/);
    if (parts.length < 5) {
        throw new Error(`Invalid cron expression: "${expression}". Expected 5 fields.`);
    }
    const [minField, hourField, domField, monField, dowField] = parts;
    return {
        minutes: expandCronField(minField, 0, 59),
        hours: expandCronField(hourField, 0, 23),
        doms: expandCronField(domField, 1, 31),
        months: expandCronField(monField, 1, 12),
        dows: expandCronField(dowField, 0, 6), // 0=Sunday
        eitherDay: !domField.startsWith("*") && !dowField.startsWith("*")
    };
}

/**
 * Whether an IANA zone name is one this runtime can read a schedule in.
 *
 * `Intl` is the authority: it throws a RangeError on a name it does not know,
 * which is the only check that tracks the tz database the process actually
 * ships. A misspelled zone must fail when the job loads, not silently read
 * the schedule as local time.
 */
export function isValidTimeZone(zone: string): boolean {
    try {
        new Intl.DateTimeFormat("en-US", { timeZone: zone });
        return true;
    } catch {
        return false;
    }
}

/** Wall-clock parts of an instant, in a zone, as the cron fields see them. */
interface WallClock {
    year: number;
    minute: number;
    hour: number;
    dom: number;
    month: number;
    dow: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();
const DOW: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function wallClockIn(candidate: Date, zone: string): WallClock {
    let formatter = formatters.get(zone);
    if (!formatter) {
        formatter = new Intl.DateTimeFormat("en-US", {
            timeZone: zone,
            hourCycle: "h23",
            weekday: "short",
            year: "numeric",
            month: "numeric",
            day: "numeric",
            hour: "numeric",
            minute: "numeric"
        });
        formatters.set(zone, formatter);
    }
    const parts: Record<string, string> = {};
    for (const part of formatter.formatToParts(candidate)) parts[part.type] = part.value;
    return {
        year: Number(parts.year),
        minute: Number(parts.minute),
        hour: Number(parts.hour),
        dom: Number(parts.day),
        month: Number(parts.month),
        dow: DOW[parts.weekday] ?? candidate.getDay()
    };
}

/**
 * The wall clock an instant reads in `zone` when one is named, else in the
 * process's own zone — which is whatever the host is set to, UTC in nearly
 * every container. A schedule that names its zone means the same wall-clock
 * hour on every host it runs on.
 */
function wallClockOf(instantMs: number, zone?: string): WallClock {
    const candidate = new Date(instantMs);
    if (zone) return wallClockIn(candidate, zone);
    return {
        year: candidate.getFullYear(),
        minute: candidate.getMinutes(),
        hour: candidate.getHours(),
        dom: candidate.getDate(),
        month: candidate.getMonth() + 1, // getMonth is 0-11
        dow: candidate.getDay()
    };
}

/**
 * The zone's offset from UTC at an instant: its wall clock read back as UTC,
 * minus the instant. Two instants with the same offset have wall clocks
 * exactly as far apart as the instants themselves.
 */
function offsetAt(instantMs: number, wall: WallClock): number {
    return Date.UTC(wall.year, wall.month - 1, wall.dom, wall.hour, wall.minute) - instantMs;
}

/** Whether a wall-clock day — month, day of month, weekday — can hold a slot. */
function dayMatches(wall: WallClock, fields: CronFields): boolean {
    if (!fields.months.includes(wall.month)) return false;
    const dom = fields.doms.includes(wall.dom);
    const dow = fields.dows.includes(wall.dow);
    return fields.eitherDay ? dom || dow : dom && dow;
}

/** Whether a wall-clock minute matches every field of the expression. */
function wallMatches(wall: WallClock, fields: CronFields): boolean {
    return dayMatches(wall, fields)
        && fields.hours.includes(wall.hour)
        && fields.minutes.includes(wall.minute);
}

const MINUTES_PER_DAY = 1440;

/**
 * How many wall-clock minutes from a non-matching `wall` to the first later
 * wall minute that could match. Never past the next wall midnight, so the
 * minutes in between share `wall`'s day and every one of them is a miss.
 */
function wallMinutesToNextCandidate(wall: WallClock, fields: CronFields): number {
    const minuteOfDay = wall.hour * 60 + wall.minute;
    if (!dayMatches(wall, fields)) return MINUTES_PER_DAY - minuteOfDay;
    if (!fields.hours.includes(wall.hour)) {
        const nextHour = fields.hours.find(hour => hour > wall.hour);
        return nextHour === undefined ? MINUTES_PER_DAY - minuteOfDay : nextHour * 60 - minuteOfDay;
    }
    const nextMinute = fields.minutes.find(minute => minute > wall.minute);
    return nextMinute === undefined ? 60 - wall.minute : nextMinute - wall.minute;
}

/**
 * The mirror of {@link wallMinutesToNextCandidate}: how many wall-clock
 * minutes back from a non-matching `wall` to the latest earlier wall minute
 * that could match. Never before 23:59 of the previous wall day.
 */
function wallMinutesToPreviousCandidate(wall: WallClock, fields: CronFields): number {
    const minuteOfDay = wall.hour * 60 + wall.minute;
    if (!dayMatches(wall, fields)) return minuteOfDay + 1;
    if (!fields.hours.includes(wall.hour)) {
        const previousHour = [...fields.hours].reverse().find(hour => hour < wall.hour);
        return previousHour === undefined ? minuteOfDay + 1 : minuteOfDay - (previousHour * 60 + 59);
    }
    const previousMinute = [...fields.minutes].reverse().find(minute => minute < wall.minute);
    return previousMinute === undefined ? wall.minute + 1 : wall.minute - previousMinute;
}

/**
 * How far forward to look for the next matching slot.
 *
 * Four years and a day, not one year. `0 0 29 2 *` — run on 29 February — is a
 * legitimate expression whose slot can be almost four years out, and a one-year
 * search never found it.
 */
const MAX_SLOT_SEARCH_MINUTES = 4 * 525960 + 1440;

const MINUTE_MS = 60_000;

/**
 * The first real minute in `[startMs, endMs)`, stepping in `direction`, whose
 * wall clock matches `fields` — the same answer as testing every minute in
 * turn, without testing every minute.
 *
 * The search moves through *real* minutes and only reads the wall clock, never
 * steps it: across a daylight-saving change a wall-clock minute is not a real
 * one. Falling back, a wall-clock step from 02:59 summer time lands on 03:00
 * winter time and skips the repeated hour; inside it, the "next" minute can be
 * an hour in the past. That is why this used to test one real minute at a
 * time — and a yearly job named in a zone cost half a million `Intl` calls,
 * blocking the event loop for a third of a second on every re-arm, and two
 * seconds for 29 February.
 *
 * Now it hops. From a miss, {@link wallMinutesToNextCandidate} says how many
 * wall minutes cannot match (the rest of a day that is the wrong date, the
 * rest of an hour that is the wrong hour, the minutes before the next listed
 * one). While the zone's offset holds, that many wall minutes are exactly
 * that many real minutes, so the hop is taken when the offset at both ends is
 * the same. When it differs, a transition lies inside the hop: the search
 * bisects for the first minute on the new offset and resumes there — every
 * minute before it is on the old offset, so its wall clock is inside the
 * stretch already known to miss. A hop is at most a day, and the one thing
 * this assumes is that no zone changes its offset and changes it back within
 * a single day, which none in the tz database does. Each day costs one
 * wall-clock read, plus about a dozen for each transition crossed.
 *
 * `direction: -1` walks back from `startMs` to `endMs` (inclusive) with the
 * mirror of the same hop, for {@link findMostRecentSlot}.
 */
function searchSlot(
    fields: CronFields,
    startMs: number,
    endMs: number,
    direction: 1 | -1,
    zone?: string
): number | undefined {
    const inWindow = (instantMs: number) => direction === 1 ? instantMs < endMs : instantMs >= endMs;
    let current = startMs;
    let wall = wallClockOf(current, zone);
    while (inWindow(current)) {
        if (wallMatches(wall, fields)) return current;
        const skip = direction === 1
            ? wallMinutesToNextCandidate(wall, fields)
            : wallMinutesToPreviousCandidate(wall, fields);
        const target = current + direction * skip * MINUTE_MS;
        const targetWall = wallClockOf(target, zone);
        const offset = offsetAt(current, wall);
        if (skip === 1 || offsetAt(target, targetWall) === offset) {
            current = target;
            wall = targetWall;
            continue;
        }
        // The offset changes inside the hop. Bisect for the first minute, in
        // the direction of travel, that is no longer on `offset`.
        let held = current;
        let changed = target;
        let changedWall = targetWall;
        while (Math.abs(changed - held) > MINUTE_MS) {
            const middle = held + direction * Math.floor(Math.abs(changed - held) / MINUTE_MS / 2) * MINUTE_MS;
            const middleWall = wallClockOf(middle, zone);
            if (offsetAt(middle, middleWall) === offset) {
                held = middle;
            } else {
                changed = middle;
                changedWall = middleWall;
            }
        }
        current = changed;
        wall = changedWall;
    }
    return undefined;
}

/**
 * Calculate the next Date after `after` that matches the cron expression.
 * Throws on invalid expressions.
 */
export function parseCronExpression(expression: string, after: Date, timezone?: string): Date {
    const fields = parseCronFields(expression);

    // From `after + 1 minute`, in real minutes — see `searchSlot`.
    const start = new Date(after);
    start.setUTCSeconds(0, 0);
    const startMs = start.getTime() + MINUTE_MS;
    const slot = searchSlot(fields, startMs, startMs + MAX_SLOT_SEARCH_MINUTES * MINUTE_MS, 1, timezone);
    if (slot !== undefined) return new Date(slot);

    // No slot inside the window. Refuse rather than invent one.
    //
    // This used to return `after + 1 minute`, which is indistinguishable from a
    // schedule that really does fire every minute — so an expression with no
    // reachable slot ran sixty times an hour, forever. `0 0 29 2 *` was caught
    // by it while the search window was a single year: a job meant to run once
    // every four years became the busiest job on the deployment.
    //
    // The caller schedules inside a `try` and reports a job it could not
    // schedule, which is the correct outcome for an expression that names no
    // time. Genuinely impossible dates (`0 0 31 2 *`) land here too, and should.
    throw new Error(
        `Cron expression "${expression}" has no matching time within ` +
        `${Math.round(MAX_SLOT_SEARCH_MINUTES / 525960)} years of ${after.toISOString()}. ` +
        "Check the day-of-month and month fields — a date such as 31 February never occurs."
    );
}

/**
 * The latest slot matching `expression` within the inclusive window
 * `[from, to]`, or `undefined` when the expression has no slot in it.
 *
 * Walks backwards from `to`, so the first hit is already the answer — in the
 * common case (a job that ran normally moments ago) that is a handful of
 * steps, not a scan of the whole window.
 *
 * `to`'s own minute is included: an instance booting at 06:00:30 has *not* run
 * the 06:00 slot — `parseCronExpression` already skipped past it to tomorrow —
 * so that slot is genuinely missed and must be a candidate.
 *
 * Seconds and milliseconds are zeroed to match how `parseCronExpression`
 * builds a slot, so the same wall-clock slot serialises to a byte-identical
 * ISO string down either path. The claim key depends on that.
 */
export function findMostRecentSlot(expression: string, from: Date, to: Date, timezone?: string): Date | undefined {
    const fields = parseCronFields(expression);

    // Real minutes, as in `parseCronExpression`: a local-time step back from
    // 02:00 winter time lands on 01:59 summer time and walks over the repeated
    // hour.
    const start = new Date(to);
    start.setUTCSeconds(0, 0);
    const startMs = start.getTime();
    const floorMs = Math.max(from.getTime(), startMs - (MAX_SLOT_SEARCH_MINUTES - 1) * MINUTE_MS);
    const slot = searchSlot(fields, startMs, floorMs, -1, timezone);
    return slot === undefined ? undefined : new Date(slot);
}

// ─── In-memory ring buffer for logs ──────────────────────────────────

const MAX_LOGS_PER_JOB = 50;

/**
 * What one run keeps of its `ctx.log` lines: up to 500 lines or 64 KB,
 * whichever comes first. The lines past that are counted, and one line at the
 * end says how many there were; every line still reaches the server log.
 *
 * Uncapped, a job logging one line per item kept them all — in the 50-run ring
 * per job, in a `cron_logs` row, and in every history read: a per-minute sync
 * of 1,000 items held 4 MB per job in memory and wrote 115 MB a day.
 */
export const MAX_CAPTURED_LOG_LINES = 500;
export const MAX_CAPTURED_LOG_BYTES = 64 * 1024;

/**
 * A run's `ctx.log` capture, capped at {@link MAX_CAPTURED_LOG_LINES} and
 * {@link MAX_CAPTURED_LOG_BYTES}. The kept lines are the first ones: once one
 * line is dropped, every later one is too, so the history reads as a prefix of
 * the run's output and never as lines with gaps between them.
 */
function createLogCapture(firstLine?: string) {
    const lines: string[] = [];
    let bytes = 0;
    let dropped = 0;
    let closed = false;
    const capture = {
        add(line: string): void {
            if (closed) return;
            const size = Buffer.byteLength(line, "utf8");
            if (dropped === 0 && lines.length < MAX_CAPTURED_LOG_LINES && bytes + size <= MAX_CAPTURED_LOG_BYTES) {
                lines.push(line);
                bytes += size;
                return;
            }
            dropped++;
        },
        /** The lines kept, and the line that says what was not. Later `add`s are ignored. */
        close(): string[] {
            if (!closed && dropped > 0) {
                lines.push(`… ${dropped} more line${dropped === 1 ? "" : "s"} not kept — see the server log`);
            }
            closed = true;
            return lines;
        }
    };
    if (firstLine !== undefined) capture.add(firstLine);
    return capture;
}

/**
 * Minimum milliseconds between scheduled executions of the same job.
 * Prevents tight re-execution loops caused by jitter or clock drift.
 */
const MIN_SCHEDULE_INTERVAL_MS = 5_000; // 5 seconds

/**
 * Largest delay setTimeout can hold. Node stores it in a 32-bit signed int;
 * anything larger silently clamps to 1ms and fires immediately, so a slot
 * further out than this must be reached in hops rather than one timer.
 */
const MAX_TIMER_DELAY_MS = 2_147_483_647; // 2^31 - 1, ~24.8 days

/**
 * `setTimeout` for a delay that may exceed {@link MAX_TIMER_DELAY_MS}: armed in
 * hops no longer than the ceiling, re-measured against the deadline on each
 * wake. Returns the function that cancels it.
 */
function setLongTimeout(callback: () => void, delayMs: number): () => void {
    const deadline = Date.now() + delayMs;
    let handle: ReturnType<typeof setTimeout>;
    const arm = () => {
        handle = setTimeout(() => {
            if (Date.now() < deadline) arm();
            else callback();
        }, Math.min(Math.max(deadline - Date.now(), 0), MAX_TIMER_DELAY_MS));
    };
    arm();
    return () => clearTimeout(handle);
}

/** A run's timeout when its definition names none. */
const DEFAULT_TIMEOUT_SECONDS = 300;

/**
 * How often a started scheduler deletes slot claims and run history past
 * retention. Both accrue one row per job per fire, so a scheduler that lives
 * for months needs to prune while it runs, not only when it next boots.
 */
const CLAIM_SWEEP_INTERVAL_MS = 60 * 60_000;

/**
 * How long a run lease outlasts the run's own timeout.
 *
 * The lease is timed on the database's clock from the moment it is taken, the
 * timeout on this process's from a moment later; without a margin a lease
 * could lapse a beat before its run is aborted and released, and another
 * process start the job alongside it.
 */
const LEASE_GRACE_SECONDS = 30;

/**
 * The lease a run with no timeout (`timeoutSeconds: Infinity`) holds.
 *
 * A lease is released when its run ends, so this only matters in two cases.
 * The holder crashed: the job is blocked — every trigger answered "already
 * executing", every slot skipped — until the lease lapses, so it must lapse
 * within an hour rather than never. The run is still going after an hour:
 * from then on another process may start the job beside it. A job that
 * legitimately runs for hours should say so with a finite `timeoutSeconds`,
 * which its lease then follows.
 */
const MAX_UNBOUNDED_LEASE_SECONDS = 3600;

/**
 * What {@link CronScheduler.startJob} answers: the run began at `startedAt`
 * (its history entry will carry the same timestamp), or it did not start and
 * `log` is the skip that says why.
 */
export type StartedCronRun =
    | { started: true; startedAt: string }
    | { started: false; log: CronJobLogEntry };

/**
 * Whether a log entry records a run that did not happen because one was
 * already executing — on this process, or on another that holds the job's run
 * lease. The shape is the documented marker of a skip, the one the Studio
 * panel reads.
 */
export function isAlreadyExecutingSkip(entry: CronJobLogEntry): boolean {
    const result = entry.result;
    return typeof result === "object" && result !== null
        && "skipped" in result && result.skipped === true
        && "reason" in result && result.reason === "already_executing";
}

/**
 * Why `timeoutSeconds` cannot be used, or `undefined` when it can. Infinity is
 * a timeout that never fires; zero, a negative number or NaN would fail every
 * run the moment it started.
 */
function invalidTimeoutReason(timeoutSeconds: number | undefined): string | undefined {
    if (timeoutSeconds === undefined || timeoutSeconds === Infinity) return undefined;
    if (typeof timeoutSeconds === "number" && Number.isFinite(timeoutSeconds) && timeoutSeconds > 0) return undefined;
    return `timeoutSeconds must be a positive number of seconds, or Infinity for none — got ${String(timeoutSeconds)}`;
}

// ─── CronScheduler ───────────────────────────────────────────────────

interface RegisteredJob {
    id: string;
    definition: CronJobDefinition;
    enabled: boolean;
    state: CronJobRunState;
    lastRunAt?: Date;
    nextRunAt?: Date;
    lastDurationMs?: number;
    lastError?: string;
    totalRuns: number;
    totalFailures: number;
    timerId?: ReturnType<typeof setTimeout>;
    logs: CronJobLogEntry[];
    /** True while a handler is actively executing (prevents concurrent runs). */
    executing: boolean;
    /**
     * The next slot a listing showed, on a process whose scheduler is not
     * started — see {@link CronScheduler.listedNextRun}.
     */
    listedSlot?: ListedSlot;
}

/**
 * A next slot computed for a listing, with what it was computed from: the
 * schedule, the zone, and the instant it was computed at.
 */
interface ListedSlot {
    schedule: string;
    timezone?: string;
    computedAt: number;
    slot: Date;
}

/**
 * What this process learned from the store about a job, for a listing: another
 * process running it, and — on a process whose scheduler is not started — its
 * run history and the slot the scheduler will fire next.
 */
interface FleetView {
    runningElsewhere?: boolean;
    summary?: CronJobRunSummary;
    nextRunAt?: Date;
}

/**
 * Whether a run may go ahead. `token` is the lease to release when it ends —
 * absent when no lease was taken, because the store has none or could not
 * answer.
 */
type LeaseOutcome =
    | { acquired: true; token?: string }
    | { acquired: false; holder?: string };

/** What one run is for, beyond the job itself. */
interface RunOptions {
    /** The slot a scheduled or catch-up run fires for. Absent for a manual run. */
    slot?: Date;
    /** A first line for the run's captured log. */
    seedLog?: string;
    /** Called with the run's start time once its handler is about to be called. */
    onStart?: (startedAt: string) => void;
}

/** A job the scheduler refused, with the definition it was refused from. */
interface RefusedJob {
    job: RejectedCronJob;
    definition: CronJobDefinition;
}

export class CronScheduler {
    private jobs = new Map<string, RegisteredJob>();
    private rejected = new Map<string, RefusedJob>();
    private started = false;
    private store?: CronStore;
    private client?: CorabaseServerClient;
    /**
     * Work `stop()` has to wait for: every run executing right now, and every
     * run's log write still on its way to the store.
     */
    private inFlight = new Set<Promise<unknown>>();
    /** The controller that ends each executing run — what `stop()` aborts. */
    private runControllers = new Set<AbortController>();
    /**
     * This process, as a run lease names it: what "already executing on …"
     * tells an operator. Each run adds its own suffix, so a release can only
     * ever clear the lease that run took.
     */
    private readonly instanceLabel = `${hostname()}:${process.pid}`;
    /** The hourly claim- and log-retention sweep, while the scheduler is started with a store. */
    private claimSweepTimer?: ReturnType<typeof setInterval>;
    private sweepingClaims = false;
    private sweepingLogs = false;

    /**
     * Set the server singleton to make it available to cron job handlers.
     *
     * `CorabaseServerClient`, not `CorabaseClient`: the object `init.ts` passes is
     * the same one it registers as the singleton, so this was always the true
     * type — and the wider annotation is what let `ctx.client.data` look like a
     * user-scoped plane inside a cron, when it is the admin-scoped one.
     */
    setClient(client: CorabaseServerClient): void {
        this.client = client;
    }

    /**
     * Attach a persistence store for cron logs.
     * When set, execution logs are written to the database after each run,
     * and counters are seeded from the database on start.
     */
    setStore(store: CronStore): void {
        this.store = store;
    }

    /**
     * Register a batch of loaded cron jobs.
     *
     * If the scheduler is already started, newly registered jobs are
     * automatically scheduled (so late-registered jobs don't sit idle).
     *
     * Validates the cron schedule on registration — invalid schedules
     * are rejected with a warning and the job is NOT registered.
     */
    registerJobs(loadedJobs: LoadedCronJob[]): void {
        for (const loaded of loadedJobs) {
            // Validate schedule up-front — reject invalid schedules
            const validation = validateCronExpression(loaded.definition.schedule);
            if (!validation.valid) {
                logger.error(`[cron] Rejecting job "${loaded.id}": invalid schedule "${loaded.definition.schedule}" — ${validation.reason}`);
                // Kept, not just logged. A rejected job is absent from
                // `listJobs()`, so from the Studio panel it is indistinguishable
                // from a file that was never written — and the commonest reason
                // to land here is a 6-field expression copied from a tool that
                // supports seconds, which is a one-character fix nobody could
                // see without boot-log access.
                this.refuse(loaded, validation.reason);
                continue;
            }
            // Rejected, not read as local time: a misspelled zone that fell
            // back silently would fire at the wrong hour on every host and
            // look like a scheduler bug. Kept in `rejected` for the same reason
            // a bad schedule is — otherwise the panel cannot tell it from a
            // file nobody wrote.
            if (loaded.definition.timezone !== undefined && !isValidTimeZone(loaded.definition.timezone)) {
                const reason =
                    `unknown timezone "${loaded.definition.timezone}" — ` +
                    'use an IANA name such as "Europe/Madrid" or "UTC"';
                logger.error(`[cron] Rejecting job "${loaded.id}": ${reason}.`);
                this.refuse(loaded, reason);
                continue;
            }
            // Same treatment: a timeout that fails every run the moment it
            // starts is a configuration error, not a run-time one.
            const timeoutProblem = invalidTimeoutReason(loaded.definition.timeoutSeconds);
            if (timeoutProblem) {
                logger.error(`[cron] Rejecting job "${loaded.id}": ${timeoutProblem}.`);
                this.refuse(loaded, timeoutProblem);
                continue;
            }
            // A re-register that now validates clears the earlier complaint.
            this.rejected.delete(loaded.id);

            const existing = this.jobs.get(loaded.id);
            if (existing) {
                logger.warn(`[cron] Duplicate cron job id: "${loaded.id}". Overwriting.`);
                this.stopJob(loaded.id);
            }

            const enabled = loaded.definition.enabled !== false;

            const job: RegisteredJob = {
                id: loaded.id,
                definition: loaded.definition,
                enabled,
                state: enabled ? "idle" : "disabled",
                totalRuns: 0,
                totalFailures: 0,
                logs: [],
                executing: false
            };
            this.jobs.set(loaded.id, job);

            // If the scheduler is already running, auto-schedule new jobs
            if (this.started && this.shouldArm(job)) {
                this.scheduleNext(loaded.id);
            }
        }
    }

    /**
     * Unregister a dynamically registered cron job (e.g. a zero-code job
     * deleted from `corabase.cron_jobs`) and cancel any pending timer for it.
     */
    unregisterJob(id: string): boolean {
        const existed = this.jobs.has(id) || this.rejected.has(id);
        this.stopJob(id);
        this.jobs.delete(id);
        this.rejected.delete(id);
        return existed;
    }

    /**
     * Start the scheduler — begins ticking all enabled jobs.
     */
    start(): void {
        if (this.started) return;
        this.started = true;

        // Seed counters from DB (non-blocking — scheduler starts immediately)
        if (this.store) {
            this.store.fetchJobStats().then((stats) => {
                for (const [jobId, data] of stats) {
                    const job = this.jobs.get(jobId);
                    if (job) {
                        job.totalRuns = data.totalRuns;
                        job.totalFailures = data.totalFailures;
                        if (data.lastRunAt) {
                            job.lastRunAt = new Date(data.lastRunAt);
                        }
                    }
                }
            }).catch((err) => {
                logger.warn("[cron] Failed to seed job stats from database", { error: err });
            });
        }

        for (const [id, job] of this.jobs) {
            if (this.shouldArm(job)) {
                this.scheduleNext(id);
            }
        }
        if (!this.store) {
            logger.warn("[cron] No cron store attached — runs are uncoordinated; with multiple app instances every instance will execute every job");
        }
        this.warnIfScaleToZero();

        // Recover slots that elapsed while nothing was ticking. Deliberately
        // not awaited: catch-up reaches the database and runs handlers, and
        // boot must not wait on either. Its own errors are contained inside.
        void this.catchUpMissedSlots();

        // Off the boot path too, and then hourly. It cannot take a claim the
        // catch-up is asking about: a job's latest claim is never swept. The
        // first log sweep is also what counts a history that predates the run
        // counters — a backlog it works through in batches, not in the boot.
        if (this.store?.sweepClaims || this.store?.sweepLogs) {
            const sweep = () => {
                void this.sweepClaims();
                void this.sweepLogs();
            };
            sweep();
            this.claimSweepTimer = setInterval(sweep, CLAIM_SWEEP_INTERVAL_MS);
            this.claimSweepTimer.unref?.();
        }

        logger.info(`Cron scheduler started with ${this.jobs.size} job(s)`, { component: "cron", jobs: this.jobs.size, timezone: processTimeZone() });
    }

    /** Delete slot claims past retention. Failures are logged; the next hour tries again. */
    private async sweepClaims(): Promise<void> {
        const store = this.store;
        if (!store?.sweepClaims || this.sweepingClaims) return;
        this.sweepingClaims = true;
        try {
            await store.sweepClaims();
        } catch (err) {
            logger.warn("[cron] The claim retention sweep failed; it runs again within the hour", { error: err });
        } finally {
            this.sweepingClaims = false;
        }
    }

    /**
     * Delete run history past retention, and count the runs not counted yet.
     * Failures are logged; the next hour tries again, from where this one
     * stopped — each batch it finished is committed.
     */
    private async sweepLogs(): Promise<void> {
        const store = this.store;
        if (!store?.sweepLogs || this.sweepingLogs) return;
        this.sweepingLogs = true;
        try {
            const { counted } = await store.sweepLogs();
            if (counted > 0) {
                logger.info(`[cron] Counted ${counted} earlier run(s) into the jobs' run totals`);
            }
        } catch (err) {
            logger.warn("[cron] The run history sweep failed; it runs again within the hour", { error: err });
        } finally {
            this.sweepingLogs = false;
        }
    }

    /**
     * Stop the scheduler: clear every timer, then wait for the runs executing
     * right now — for at most `timeoutMs` when given.
     *
     * A run still going when the budget runs out has its `ctx.signal` aborted
     * and ends there, recorded as a failure that says why. Its slot stays
     * claimed, so no other instance re-runs it; a handler that must not be cut
     * short should watch its signal and leave its work resumable.
     *
     * Nothing is scheduled after `stop()`, whether or not the returned promise
     * is awaited: the timers are cleared before it first yields.
     */
    async stop(timeoutMs?: number): Promise<void> {
        this.started = false;
        for (const [id] of this.jobs) {
            this.stopJob(id);
        }
        if (this.claimSweepTimer) {
            clearInterval(this.claimSweepTimer);
            this.claimSweepTimer = undefined;
        }
        if (this.inFlight.size === 0) return;

        const settled = Promise.allSettled([...this.inFlight]).then(() => true);
        if (timeoutMs === undefined) {
            await settled;
            return;
        }
        let budget: ReturnType<typeof setTimeout> | undefined;
        const finished = await Promise.race([
            settled,
            new Promise<false>((resolve) => {
                budget = setTimeout(() => resolve(false), timeoutMs);
                if (budget && typeof budget === "object" && "unref" in budget) {
                    budget.unref();
                }
            })
        ]);
        clearTimeout(budget);
        if (finished || this.runControllers.size === 0) return;

        logger.warn(`[cron] ${this.runControllers.size} run(s) still executing after ${timeoutMs}ms — aborting them`);
        for (const controller of this.runControllers) {
            controller.abort(new Error("The server is shutting down; the run was stopped before it finished"));
        }
    }

    /**
     * List all registered jobs with their current status.
     */
    listJobs(): CronJobStatus[] {
        return [...this.jobs.values()].map((job) => this.toStatus(job));
    }

    /** Keep a refused job, so the admin surface can say why it never runs. */
    private refuse(loaded: LoadedCronJob, reason: string): void {
        this.rejected.set(loaded.id, {
            job: {
                id: loaded.id,
                name: loaded.definition.name ?? loaded.id,
                schedule: loaded.definition.schedule,
                reason
            },
            definition: loaded.definition
        });
    }

    /**
     * Jobs that loaded but whose schedule the scheduler refused.
     *
     * Kept apart from {@link listJobs} because they are not jobs — nothing will
     * run them — but they must be reachable, or "my cron is missing" and "my
     * cron will never fire" look identical from the admin panel.
     */
    listRejectedJobs(): RejectedCronJob[] {
        return [...this.rejected.values()].map(refused => refused.job);
    }

    /**
     * {@link listRejectedJobs}, those whose definition matches — how a surface
     * finds a refused job by what it is, as {@link jobIdsWhere} does for the
     * registered ones.
     */
    rejectedJobsWhere(predicate: (definition: CronJobDefinition) => boolean): RejectedCronJob[] {
        return [...this.rejected.values()].filter(refused => predicate(refused.definition)).map(refused => refused.job);
    }

    /**
     * The ids of the registered jobs whose definition matches — how a surface
     * finds a job by what it is rather than by the file it happens to live in.
     */
    jobIdsWhere(predicate: (definition: CronJobDefinition) => boolean): string[] {
        return [...this.jobs.values()].filter(job => predicate(job.definition)).map(job => job.id);
    }

    /**
     * Get a single job status by ID.
     */
    getJob(id: string): CronJobStatus | undefined {
        const job = this.jobs.get(id);
        return job ? this.toStatus(job) : undefined;
    }

    /**
     * {@link listJobs}, as the fleet sees it rather than this process alone.
     *
     * Reads the store: every job's enabled state — a pause another replica
     * made — whether another process holds its run lease, and each job's run
     * count and last run from `cron_logs`. The counters in this process's
     * memory count only the runs it made: the `api` role runs nothing and
     * would say 0 runs for a job the worker has run a thousand times, and one
     * of two scheduling replicas never sees the slots the other one claimed.
     *
     * A store that cannot answer leaves this process's own view, with a
     * warning: a listing is not worth failing.
     */
    async fetchJobs(): Promise<CronJobStatus[]> {
        const jobs = [...this.jobs.values()];
        const views = await this.readFleet(jobs);
        return jobs.map(job => this.toStatus(job, views.get(job.id)));
    }

    /** {@link getJob}, as {@link fetchJobs} reads it. */
    async fetchJob(id: string): Promise<CronJobStatus | undefined> {
        const job = this.jobs.get(id);
        if (!job) return undefined;
        const views = await this.readFleet([job]);
        return this.toStatus(job, views.get(id));
    }

    /**
     * Get log entries for a job.
     */
    getJobLogs(id: string, limit?: number): CronJobLogEntry[] {
        const job = this.jobs.get(id);
        if (!job) return [];
        const logs = [...job.logs].reverse(); // newest first
        return limit ? logs.slice(0, limit) : logs;
    }

    /**
     * Get log entries for a job from the database (if store is available).
     * Falls back to in-memory logs if no store is configured, or if the store
     * has none — a run whose row is still being written.
     *
     * Throws when the store cannot read the history. This process's memory is
     * not a stand-in for it: it is empty on the `api` role and after a
     * restart, and holds one replica's runs at most.
     */
    async getJobLogsFromDb(id: string, limit?: number): Promise<CronJobLogEntry[]> {
        if (this.store) {
            const dbLogs = await this.store.fetchLogs(id, limit);
            if (dbLogs.length > 0) return dbLogs;
        }
        // Fallback to in-memory
        return this.getJobLogs(id, limit);
    }

    /**
     * Enable or disable a job in this process only. `null` returns it to what
     * its code declares.
     *
     * {@link persistJobEnabled} is what the admin API calls: this alone is
     * forgotten on restart and reaches no other replica.
     */
    setJobEnabled(id: string, enabled: boolean | null): CronJobStatus | undefined {
        const job = this.jobs.get(id);
        if (!job) return undefined;

        const effective = enabled ?? this.codeEnabled(job);
        this.applyEnabled(job, effective);

        if (effective && this.started) {
            this.scheduleNext(id);
        } else if (!this.shouldArm(job)) {
            this.stopJob(id);
        }

        return this.toStatus(job);
    }

    /**
     * Enable or disable a job for every process that runs it, and keep it that
     * way across restarts and redeploys: `true` or `false` overrides the code's
     * `enabled`, `null` hands the decision back to it.
     *
     * The override is written to the store first, and only then applied here,
     * so a write that fails throws and changes nothing — a pause that only the
     * replica serving the request would honour is the failure this exists to
     * end. Every scheduler reads the override when a slot comes due, before it
     * claims the slot.
     *
     * Without a store that keeps the state (a driver with no SQL, persistence
     * switched off, a custom store) this is {@link setJobEnabled}: local, and
     * gone on restart.
     */
    async persistJobEnabled(id: string, enabled: boolean | null, updatedBy?: string): Promise<CronJobStatus | undefined> {
        if (!this.jobs.has(id)) return undefined;
        if (this.store?.saveEnabledOverride) {
            await this.store.saveEnabledOverride(id, enabled, updatedBy);
        }
        return this.setJobEnabled(id, enabled);
    }

    /**
     * Manually trigger a job execution immediately.
     *
     * Returns `undefined` if the job doesn't exist.
     * If the job is currently executing — here, or on another process that
     * holds its run lease — returns the log entry with a `skipped: true`
     * result rather than running concurrently; {@link isAlreadyExecutingSkip}
     * recognises it.
     */
    async triggerJob(id: string): Promise<CronJobLogEntry | undefined> {
        const job = this.jobs.get(id);
        if (!job) return undefined;

        // Concurrency guard — don't run two instances simultaneously
        if (job.executing) {
            logger.warn(`[cron] Skipping manual trigger of "${id}" — already executing`);
            return this.recordSkip(job, "already_executing", true);
        }

        return this.executeJob(job, true);
    }

    /**
     * Start a job now and answer as soon as the run has begun, not when it
     * ends — the manual trigger's `?async=1`.
     *
     * The synchronous {@link triggerJob} holds its HTTP request open for the
     * whole run, and a proxy in front of the server (many stop at 60 s) cuts
     * a long job's answer while the run carries on. This resolves once the
     * run lease is held and the handler is about to be called, so a run that
     * cannot start — already executing here or on the lease holder — is still
     * answered as the skip it is. The run itself is tracked like any other:
     * `stop()` waits for it, and its outcome lands in the run history, where
     * the entry carries `manual: true` and the `startedAt` returned here.
     *
     * Returns `undefined` if the job doesn't exist.
     */
    async startJob(id: string): Promise<StartedCronRun | undefined> {
        const job = this.jobs.get(id);
        if (!job) return undefined;

        if (job.executing) {
            logger.warn(`[cron] Skipping manual trigger of "${id}" — already executing`);
            return { started: false, log: this.recordSkip(job, "already_executing", true) };
        }

        let onStart!: (startedAt: string) => void;
        const begun = new Promise<string>((resolve) => { onStart = resolve; });
        const run = this.executeJob(job, true, { onStart });
        // Whichever comes first: the handler being called, or the run ending
        // without it (a skip). A run that starts settles `begun` first, since
        // `onStart` is called before the handler is awaited.
        const first = await Promise.race([
            begun.then((startedAt) => ({ startedAt })),
            run.then((log) => ({ log }))
        ]);
        if ("startedAt" in first) return { started: true, startedAt: first.startedAt };
        return { started: false, log: first.log };
    }

    /**
     * Record a run that did not happen because the previous one had not
     * finished.
     *
     * Written to `cron_logs`, not only to the in-memory ring. An overlap is the
     * signature of a job that has outgrown its schedule — the one thing you want
     * to see in the history rather than infer from a gap in it — and until now
     * the scheduled path left no trace at all beyond a warning in the process
     * log, which is gone by the time anyone asks. The manual path wrote a ring
     * entry that vanished on restart.
     *
     * `success: true` is deliberate: nothing failed. The `result.skipped` flag
     * and the reason are what distinguishes it, and the Studio panel reads them.
     */
    private recordSkip(job: RegisteredJob, reason: string, manual: boolean, runningOn?: string): CronJobLogEntry {
        const now = new Date().toISOString();
        const why = reason === "already_executing" ? "the previous run has not finished" : reason;
        const logEntry: CronJobLogEntry = {
            jobId: job.id,
            startedAt: now,
            finishedAt: now,
            durationMs: 0,
            success: true,
            result: { skipped: true, reason },
            logs: [`Skipped: ${why}${runningOn ? ` — it is running on ${runningOn}` : ""}`],
            manual
        };

        job.logs.push(logEntry);
        if (job.logs.length > MAX_LOGS_PER_JOB) job.logs.shift();

        // Tracked like a run's own write, so a shutdown does not close the pool
        // under it.
        if (this.store) {
            this.track(this.store.insertLog(logEntry).catch((persistErr) => {
                logger.error(`[cron] Failed to persist skip for "${job.id}"`, { error: persistErr });
            }));
        }

        return logEntry;
    }

    // ─── Internal ────────────────────────────────────────────────────

    /** What the job's own definition says, before any override. */
    private codeEnabled(job: RegisteredJob): boolean {
        return job.definition.enabled !== false;
    }

    /**
     * Whether the enabled state lives in the store, where every process reads
     * it, rather than in this process alone.
     */
    private sharesEnabledState(): boolean {
        return Boolean(this.store?.fetchJobStates && this.store.saveEnabledOverride);
    }

    /**
     * Whether a job gets a timer here. A job paused in this process's memory
     * needs none — nothing but this process can resume it. A job whose state
     * the store keeps does, paused or not: another replica may resume it, and
     * reading the state when its slot comes due is how this one finds out.
     */
    private shouldArm(job: RegisteredJob): boolean {
        return job.enabled || this.sharesEnabledState();
    }

    /** Set a job's enabled flag, and its state with it unless a run is in progress. */
    private applyEnabled(job: RegisteredJob, enabled: boolean): void {
        job.enabled = enabled;
        if (job.executing) return;
        if (!enabled) job.state = "disabled";
        else if (job.state === "disabled") job.state = "idle";
    }

    /**
     * Whether a job may run now: the store's override when it keeps one, else
     * the code's `enabled`.
     *
     * One query per fire, before the slot is claimed — a paused job does not
     * spend its slot. A store that cannot answer falls back to the code's
     * `enabled`, with a warning: a scheduled run fails open, as it does when
     * the claims table cannot answer, because a broken state table must not
     * silently stop every job.
     */
    private async isEnabledNow(job: RegisteredJob): Promise<boolean> {
        if (!this.store?.fetchJobStates || !this.sharesEnabledState()) return job.enabled;
        try {
            const state = (await this.store.fetchJobStates([job.id])).get(job.id);
            const enabled = state?.enabled ?? this.codeEnabled(job);
            this.applyEnabled(job, enabled);
            return enabled;
        } catch (err) {
            const enabled = this.codeEnabled(job);
            logger.warn(
                `[cron] Could not read the enabled state of "${job.id}" — falling back to the code's ` +
                `enabled (${enabled}); a pause made from the admin API is not being honoured`,
                { error: err }
            );
            return enabled;
        }
    }

    /**
     * How long a run's lease lasts: the run's timeout and a grace, so that a
     * crashed holder frees the job once its run would have been aborted
     * anyway. No timeout gets {@link MAX_UNBOUNDED_LEASE_SECONDS}.
     */
    private leaseSeconds(job: RegisteredJob): number {
        const timeout = job.definition.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;
        return Number.isFinite(timeout) ? timeout + LEASE_GRACE_SECONDS : MAX_UNBOUNDED_LEASE_SECONDS;
    }

    /**
     * Take the job's run lease, the cross-process half of "already
     * executing". A store without leases, or one that cannot answer, lets the
     * run go ahead unleased — with a warning in the second case — the same way
     * a claim that cannot answer does.
     */
    private async acquireLease(job: RegisteredJob): Promise<LeaseOutcome> {
        if (!this.store?.tryAcquireRunLease) return { acquired: true };
        const token = `${this.instanceLabel}#${randomUUID().slice(0, 8)}`;
        try {
            const lease = await this.store.tryAcquireRunLease(job.id, token, this.leaseSeconds(job));
            return lease.acquired ? { acquired: true, token } : lease;
        } catch (err) {
            logger.warn(
                `[cron] Could not take the run lease for "${job.id}" — running without it, ` +
                "so another process may run it at the same time",
                { error: err }
            );
            return { acquired: true };
        }
    }

    /** Release a lease this run took. A release that fails leaves it to lapse. */
    private async releaseLease(job: RegisteredJob, token: string): Promise<void> {
        try {
            await this.store?.releaseRunLease?.(job.id, token);
        } catch (err) {
            logger.warn(
                `[cron] Could not release the run lease for "${job.id}" — it lapses on its own ` +
                `within ${this.leaseSeconds(job)}s`,
                { error: err }
            );
        }
    }

    /**
     * What the store says about `jobs` beyond this process — see
     * {@link fetchJobs}. Applies the enabled state it reads, and returns the
     * rest as a view for {@link toStatus}. Never throws.
     */
    private async readFleet(jobs: RegisteredJob[]): Promise<Map<string, FleetView>> {
        const views = new Map<string, FleetView>();
        const viewOf = (id: string): FleetView => {
            let view = views.get(id);
            if (!view) {
                view = {};
                views.set(id, view);
            }
            return view;
        };
        const store = this.store;
        const ids = jobs.map(job => job.id);

        if (store?.fetchJobStates && this.sharesEnabledState() && ids.length > 0) {
            try {
                const states = await store.fetchJobStates(ids);
                for (const job of jobs) {
                    const state = states.get(job.id);
                    this.applyEnabled(job, state?.enabled ?? this.codeEnabled(job));
                    if (state?.runningBy && !job.executing) viewOf(job.id).runningElsewhere = true;
                }
            } catch (err) {
                logger.warn("[cron] Could not read the jobs' shared state — listing what this process knows", { error: err });
            }
        }

        // Only where nothing is scheduled: a started scheduler has its own next
        // slots.
        if (!this.started) {
            const now = new Date();
            for (const job of jobs) {
                try {
                    viewOf(job.id).nextRunAt = this.listedNextRun(job, now);
                } catch {
                    // A schedule with no reachable slot has no next run to show.
                }
            }
        }
        // Wherever this process stands. Its own counters are seeded from the
        // store once, at start, and after that count only its own runs:
        // with two replicas scheduling, a slot the other one claimed never
        // reached them, and the card said "idle, 0 runs" over a history that
        // listed the failure.
        if (store?.fetchRunSummaries && ids.length > 0) {
            try {
                const summaries = await store.fetchRunSummaries(ids);
                for (const [id, summary] of summaries) viewOf(id).summary = summary;
            } catch (err) {
                logger.warn("[cron] Could not read the jobs' run history — listing what this process knows", { error: err });
            }
        }
        return views;
    }

    /**
     * The next slot of `job` after `now`, for a listing on a process whose
     * scheduler is not started — the `api` role, which Studio's Cron panel
     * polls every 15 seconds.
     *
     * Cached on the job. The key is the job's schedule and zone (a re-register
     * replaces the job, and with it the cache); the entry holds while
     * `computedAt <= now < slot`. That is the same answer, not an
     * approximation: the search found no matching minute between
     * `computedAt`'s next minute and `slot`, so from any later instant before
     * `slot` it lands on `slot` again. A clock that moves back, or reaching the
     * slot, recomputes. The cache holds a pure function of the schedule, so
     * there is nothing user- or role-scoped in it.
     */
    private listedNextRun(job: RegisteredJob, now: Date): Date {
        const { schedule, timezone } = job.definition;
        const nowMs = now.getTime();
        const cached = job.listedSlot;
        if (
            cached
            && cached.schedule === schedule
            && cached.timezone === timezone
            && cached.computedAt <= nowMs
            && nowMs < cached.slot.getTime()
        ) {
            return cached.slot;
        }
        const slot = parseCronExpression(schedule, now, timezone);
        job.listedSlot = { schedule, timezone, computedAt: nowMs, slot };
        return slot;
    }

    /**
     * Warn once at start when the process looks like it is running on a
     * platform that freezes or evicts instances between requests, where the
     * in-process timers this scheduler relies on never fire.
     *
     * Advisory only: any failure here is swallowed so a detection bug can
     * never take a production boot down.
     */
    private warnIfScaleToZero(): void {
        try {
            const warning = buildScaleToZeroWarning(
                [...this.jobs.values()].map((job) => ({ id: job.id, enabled: job.enabled }))
            );
            if (warning) {
                logger.warn(warning.message, warning.data);
            }
        } catch {
            // Never let the advisory check affect startup.
        }
    }

    /**
     * Schedule the next execution for a job.
     *
     * Safety guarantees:
     * 1. Clears any existing timer first (prevents leaked/duplicate timers)
     * 2. Enforces a minimum delay to prevent tight loops from jitter
     * 3. Unref's the timer so it doesn't prevent process exit
     * 4. Re-checks enabled & started state before executing
     * 5. Concurrency guard prevents overlapping handler executions
     */
    private scheduleNext(id: string): void {
        const job = this.jobs.get(id);
        if (!job || !this.started || !this.shouldArm(job)) return;

        // Clear any previously scheduled timer to prevent double-firing
        this.stopJob(id);

        try {
            const now = new Date();
            const nextRun = parseCronExpression(job.definition.schedule, now, job.definition.timezone);
            job.nextRunAt = nextRun;

            const rawDelay = nextRun.getTime() - now.getTime();
            // Enforce a minimum delay to prevent tight re-execution loops
            // from event loop jitter or near-zero setTimeout drift
            const delay = Math.max(rawDelay, MIN_SCHEDULE_INTERVAL_MS);

            // A slot past the 32-bit timer ceiling cannot be armed directly:
            // setTimeout would clamp it to 1ms and fire at once, and since the
            // slot is already claimed by then, every wake re-schedules the same
            // overflowing delay — a permanent hot loop, not a late job. Sleep
            // to the ceiling and re-derive the delay on waking instead; the
            // cron expression stays the source of truth across the hops.
            if (delay > MAX_TIMER_DELAY_MS) {
                const hop = setTimeout(() => {
                    if (this.started && this.shouldArm(job)) this.scheduleNext(id);
                }, MAX_TIMER_DELAY_MS);
                if (hop && typeof hop === "object" && "unref" in hop) {
                    hop.unref();
                }
                job.timerId = hop;
                return;
            }

            const timer = setTimeout(async () => {
                // Re-check state: the scheduler may have been stopped between
                // when we scheduled and when we fire
                if (!this.started) return;

                // A timer can wake before its slot: a delay past the 32-bit
                // ceiling, a clock stepped backwards by NTP, a VM resuming from
                // suspend. Claiming on an early wake is unrecoverable — claims
                // are permanent, so the slot would be burned and the real run
                // silently skipped when it came due. Re-derive from the wall
                // clock and re-arm instead; only the fire that is genuinely due
                // may claim.
                if (Date.now() < nextRun.getTime()) {
                    this.scheduleNext(id);
                    return;
                }

                // Paused or resumed — perhaps by another replica, perhaps
                // before this process started. Asked of the store at every
                // fire, and before the claim, so a paused job leaves its slot
                // unspent.
                if (!(await this.isEnabledNow(job))) {
                    if (this.started && this.shouldArm(job)) this.scheduleNext(id);
                    return;
                }
                if (!this.started) return;

                // Concurrency guard: if somehow we're already executing, skip
                if (job.executing) {
                    logger.warn(`[cron] Skipping scheduled run of "${id}" — still executing from previous run`);
                    // Recorded as well as logged: a job that keeps overlapping
                    // has outgrown its schedule, and that is visible in the run
                    // history or nowhere.
                    this.recordSkip(job, "already_executing", false);
                    // Re-schedule to try again later
                    this.scheduleNext(id);
                    return;
                }

                // Cross-instance guard: claim the scheduled slot in the store.
                // The slot is the scheduled fire time — deterministic across
                // instances — so exactly one instance wins each (job, slot) pair.
                // A store without tryClaimRun (pre-claims custom implementation)
                // runs uncoordinated; a throwing store fails open — either way
                // this callback must never reject, or the job would silently
                // stop rescheduling.
                if (this.store?.tryClaimRun) {
                    let claimed = true;
                    try {
                        claimed = await this.store.tryClaimRun(id, nextRun.toISOString());
                    } catch (err) {
                        logger.warn(`[cron] Claim check threw for "${id}" — running uncoordinated`, { error: err });
                    }
                    if (!claimed) {
                        logger.info(`[cron] Slot ${nextRun.toISOString()} for "${id}" claimed by another instance — skipping`);
                        if (this.started && this.shouldArm(job)) {
                            this.scheduleNext(id);
                        }
                        return;
                    }
                }

                // Takes the run lease: a manual trigger in progress on another
                // process — the api role's, say — turns this slot into a
                // recorded skip rather than a second run beside it.
                await this.executeJob(job, false, { slot: nextRun });

                // Schedule the next tick (only if still started + armed)
                if (this.started && this.shouldArm(job)) {
                    this.scheduleNext(id);
                }
            }, delay);

            // Unref the timer so it doesn't prevent Node.js from exiting
            // during graceful shutdown
            if (timer && typeof timer === "object" && "unref" in timer) {
                timer.unref();
            }

            job.timerId = timer;
        } catch (err: unknown) {
            logger.error(`[cron] Failed to schedule "${id}"`, { error: err });
            job.state = "error";
            job.lastError = err instanceof Error ? err.message : String(err);
        }
    }

    /**
     * Run any slot that elapsed while no instance was holding a timer for it.
     *
     * Only jobs that opted in via `catchUpWindowSeconds` are considered, and
     * only their single most recent missed slot — see the field's docs for why
     * both limits are deliberate.
     *
     * The claim is what makes this safe. In the ordinary case — an instance
     * restarting minutes after a slot ran normally — the most recent slot is
     * already claimed, so this costs one `tryClaimRun` per job per boot and
     * does nothing. A slot is only executed when no instance, past or present,
     * ever claimed it.
     *
     * Never throws: a failure here must not take down a scheduler that is
     * otherwise ticking correctly.
     */
    private async catchUpMissedSlots(): Promise<void> {
        // Every job with a window whose state the store may override, not only
        // the ones enabled here: a job the code disables can be resumed from
        // the admin API, and one it enables can be paused there. Each is asked
        // below, before its claim.
        const candidates = [...this.jobs.values()].filter(
            job => this.shouldArm(job) && (job.definition.catchUpWindowSeconds ?? 0) > 0
        );
        if (candidates.length === 0) return;

        // A claims-capable store is the whole safety mechanism. Without one,
        // every boot would look like "this slot never ran" and an instance
        // recycled twice an hour would re-run the same hourly job twice an
        // hour. Refusing to catch up is the correct degradation.
        if (!this.store?.tryClaimRun) {
            logger.warn(
                `[cron] Catch-up is configured on ${candidates.length} job(s) but no claims-capable store is attached — skipping. ` +
                "Without claims a restart cannot tell an unrun slot from one the previous instance already ran."
            );
            return;
        }

        for (const job of candidates) {
            try {
                if (!this.started || job.executing) continue;
                // The persisted pause outlives the deploy that is catching up.
                if (!(await this.isEnabledNow(job))) continue;
                if (!this.started || job.executing) continue;

                // Read per job, not once for the pass: the jobs ahead of this
                // one ran their catch-ups first, and this job's own timer may
                // have fired newer slots meanwhile. Its most recent slot is the
                // one as of now, or a stale one runs after newer ones already did.
                const now = new Date();
                const windowSeconds = job.definition.catchUpWindowSeconds!;
                const from = new Date(now.getTime() - windowSeconds * 1000);
                const slot = findMostRecentSlot(job.definition.schedule, from, now, job.definition.timezone);
                if (!slot) continue;

                const slotIso = slot.toISOString();

                // Same key the scheduled path claims with, so a slot that fired
                // normally is already taken and this is a no-op.
                let claimed: boolean;
                try {
                    claimed = await this.store.tryClaimRun(job.id, slotIso);
                } catch (err) {
                    // Fail closed, unlike the scheduled path. A missed slot is
                    // a recovery, not an obligation — running it against a
                    // store that cannot tell us whether it already ran risks a
                    // duplicate on every boot.
                    logger.warn(`[cron] Catch-up claim threw for "${job.id}" — skipping catch-up`, { error: err });
                    continue;
                }

                if (!claimed) continue;

                const lateBy = Math.round((now.getTime() - slot.getTime()) / 1000);
                logger.info(`[cron] Catching up missed slot ${slotIso} for "${job.id}" (${lateBy}s late)`);

                await this.executeJob(job, false, {
                    slot,
                    seedLog: `⏰ Catch-up run for missed slot ${slotIso} (${lateBy}s late)`
                });
            } catch (err) {
                logger.error(`[cron] Catch-up failed for "${job.id}"`, { error: err });
            }
        }
    }

    /**
     * Stop a single job's timer and clear its next run state.
     */
    private stopJob(id: string): void {
        const job = this.jobs.get(id);
        if (job?.timerId) {
            clearTimeout(job.timerId);
            job.timerId = undefined;
            job.nextRunAt = undefined;
        }
    }

    /**
     * Execute a job's handler with full isolation and safety.
     *
     * - Sets a concurrency flag to prevent overlapping runs
     * - Wraps handler in a timeout race
     * - Captures all logs, errors, and results
     * - Persists to store (non-blocking) if available
     * - Always restores state even on catastrophic errors
     */
    private executeJob(
        job: RegisteredJob,
        manual: boolean,
        run: RunOptions = {}
    ): Promise<CronJobLogEntry> {
        // Aborted when the run is over before its handler is: the timeout
        // below, or `stop()` giving up on it. Without it the timeout only
        // stopped the scheduler waiting: the handler's `fetch` kept its socket,
        // so a job whose timeout matches its interval leaked one abandoned
        // request per tick while every run was already marked failed.
        const abort = new AbortController();
        this.runControllers.add(abort);
        const execution = this.runJob(job, manual, abort, run);
        this.track(execution);
        return execution.finally(() => {
            this.runControllers.delete(abort);
        });
    }

    /** Hold `stop()` until `work` settles. */
    private track(work: Promise<unknown>): void {
        this.inFlight.add(work);
        const release = () => { this.inFlight.delete(work); };
        work.then(release, release);
    }

    private async runJob(
        job: RegisteredJob,
        manual: boolean,
        abort: AbortController,
        { slot, seedLog, onStart }: RunOptions
    ): Promise<CronJobLogEntry> {
        // Checked here as well as by each caller, because each caller awaits
        // something (a claim, a state read) between its own check and this.
        if (job.executing) {
            return this.recordSkip(job, "already_executing", manual);
        }
        // Set executing flag — prevents concurrent runs. Taken before the lease
        // is awaited, so a second trigger on this process cannot slip in.
        job.executing = true;

        // The lease is what keeps the other processes off: the worker's
        // scheduled run and the api role's manual trigger never saw each
        // other's in-process flag.
        const lease = await this.acquireLease(job);
        if (!lease.acquired) {
            job.executing = false;
            logger.warn(`[cron] Skipping ${manual ? "manual trigger" : "scheduled run"} of "${job.id}" — it is running on ${lease.holder ?? "another process"}`);
            return this.recordSkip(job, "already_executing", manual, lease.holder ?? "another process");
        }

        const startedAt = new Date();
        // A caller-supplied first line, stored with the run's own output. A
        // catch-up uses it to say so in the persisted log, where an operator
        // reading `cron_logs` will actually see it — `manual` is the only other
        // provenance the entry carries, and a catch-up is not manual.
        const capturedLogs = createLogCapture(seedLog || undefined);

        const ctx: CronJobContext = {
            jobId: job.id,
            // The slot the run is for, not the moment it began: a catch-up
            // starts long after its slot, and even a punctual run starts
            // after the lease's round trip. A manual run has no slot.
            scheduledAt: slot ?? startedAt,
            signal: abort.signal,
            log: (...args: unknown[]) => {
                const line = args.map((a) =>
                    typeof a === "string" ? a : JSON.stringify(a)
                ).join(" ");
                // Capped — see `MAX_CAPTURED_LOG_LINES`. The process log below
                // is not: it gets every line.
                capturedLogs.add(line);
                // Also to the process log. `cron_logs` is behind the admin
                // API, so a line that went only there was missing from the
                // platform's logs, which is where an operator looks when a
                // run goes wrong. The values are redacted on the way: a
                // stringified object reaches the logger as text, and the
                // logger's own pass over the message only removes `Failed
                // query:` spans from it.
                //
                // `ctx.log("scored", { leads: 3 })` — text, then one object —
                // is a message with fields: the object's keys become fields
                // of the process log line, where a filter can read them, not
                // JSON inside its text. Any other mix is joined as before.
                const fields = trailingFields(args);
                if (fields) {
                    logger.info(
                        args.slice(0, -1).map((a) => typeof a === "string" ? a : stringifyForLog(a)).join(" "),
                        { ...fields, component: "cron", cron: job.id }
                    );
                } else {
                    logger.info(
                        args.map((a) => typeof a === "string" ? a : stringifyForLog(a)).join(" "),
                        { component: "cron", cron: job.id }
                    );
                }
            },
            // `corabase` (and its deprecated alias `rebase`), and only that: it matches the singleton import and
            // `defineFunction`'s context. The old `client` alias re-exposed
            // `client.data`, the name `CorabaseServerClient` deliberately omits so
            // that the admin-scoped plane is spelled `dataAsAdmin` everywhere.
            corabase: this.client!,
            rebase: this.client!
        };

        job.state = "running";
        job.lastRunAt = startedAt;
        job.totalRuns++;
        onStart?.(startedAt.toISOString());

        let success = true;
        let error: string | undefined;
        let result: unknown;

        // The run ends when the handler settles or when `abort` fires,
        // whichever is first — so an abort ends the run even for a handler
        // that ignores its signal, and the run is recorded rather than left
        // "running" forever.
        const aborted = new Promise<never>((_, reject) => {
            const end = () => reject(abort.signal.reason);
            if (abort.signal.aborted) end();
            else abort.signal.addEventListener("abort", end, { once: true });
        });
        // Handled here as well as by the race: a handler that throws before
        // the race is entered leaves nothing else listening.
        aborted.catch(() => undefined);

        try {
            // Race with timeout. Past the 32-bit timer ceiling a plain
            // setTimeout fires after 1ms, so a month-long timeout would fail
            // every run at once; Infinity is no timeout at all.
            const timeout = (job.definition.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS) * 1000;
            const cancelTimeout = Number.isFinite(timeout)
                ? setLongTimeout(
                    () => abort.abort(new Error(`Cron job "${job.id}" timed out after ${timeout}ms`)),
                    timeout
                )
                : undefined;

            try {
                result = await Promise.race([Promise.resolve(job.definition.handler(ctx)), aborted]);
            } finally {
                cancelTimeout?.();
            }
        } catch (err: unknown) {
            success = false;
            // Redacted at the point of capture, not just on the way to the log:
            // this string is persisted into `cron_logs` and rendered in the
            // Studio cron panel, and a job that fails on a query would
            // otherwise store `Failed query: <sql>\nparams: <values>` — the
            // statement and every bound value — in a table, indefinitely.
            error = redactSensitiveText(err instanceof Error ? err.message : String(err));
            job.totalFailures++;
        } finally {
            // The lease before the flag: in between, a trigger on this process
            // would pass the flag and then find its own process's lease held.
            if (lease.token) await this.releaseLease(job, lease.token);
            // Always clear executing flag — even on catastrophic errors
            job.executing = false;
        }

        const finishedAt = new Date();
        const durationMs = finishedAt.getTime() - startedAt.getTime();

        job.state = success ? (job.enabled ? "idle" : "disabled") : "error";
        job.lastDurationMs = durationMs;
        job.lastError = error;

        const logEntry: CronJobLogEntry = {
            jobId: job.id,
            startedAt: startedAt.toISOString(),
            finishedAt: finishedAt.toISOString(),
            durationMs,
            success,
            error,
            result: result !== undefined ? result : undefined,
            logs: capturedLogs.close(),
            manual
        };

        // Push to ring buffer
        job.logs.push(logEntry);
        if (job.logs.length > MAX_LOGS_PER_JOB) {
            job.logs.shift();
        }

        // Persist to database (non-blocking for the run, but tracked, so a
        // shutdown does not close the pool under the write)
        if (this.store) {
            this.track(this.store.insertLog(logEntry).catch((persistErr) => {
                logger.error(`[cron] Failed to persist log for "${job.id}"`, { error: persistErr });
            }));
        }

        // The run's outcome as fields — job, duration, outcome, and the
        // handler's result when it is small — so "which runs failed" and "how
        // long does this job take" are filters, not text searches.
        const runFields: Record<string, unknown> = {
            component: "cron",
            cron: job.id,
            outcome: success ? "success" : "failure",
            durationMs,
            ...(manual ? { manual: true } : undefined),
            ...(slot ? { scheduledAt: slot.toISOString() } : undefined),
        };
        const resultField = smallResult(result);
        if (resultField !== undefined) runFields.result = resultField;
        if (success) {
            logger.info(`Cron job "${job.id}" completed in ${durationMs}ms`, runFields);
        } else {
            logger.error(`Cron job "${job.id}" failed in ${durationMs}ms: ${error}`, { ...runFields, error });
        }

        return logEntry;
    }

    /**
     * A job's status: this process's own record, overlaid with what `view`
     * read from the store. A paused job shows no next run, even where its
     * timer stays armed to read the state again at that slot.
     */
    private toStatus(job: RegisteredJob, view: FleetView = {}): CronJobStatus {
        const summary = view.summary;
        const nextRunAt = job.enabled ? (job.nextRunAt ?? view.nextRunAt) : undefined;
        let state = job.state;
        if (!job.executing) {
            if (view.runningElsewhere) state = "running";
            else if (summary && job.enabled) state = summary.lastSuccess === false ? "error" : "idle";
        }
        return {
            id: job.id,
            // Same fallback the two `listJobs` paths already applied: `name` is
            // optional and the id is the file's own name.
            name: job.definition.name ?? job.id,
            description: job.definition.description,
            schedule: job.definition.schedule,
            enabled: job.enabled,
            state,
            lastRunAt: summary ? summary.lastRunAt : job.lastRunAt?.toISOString(),
            nextRunAt: nextRunAt?.toISOString(),
            lastDurationMs: summary ? summary.lastDurationMs : job.lastDurationMs,
            lastError: summary ? (summary.lastSuccess === false ? summary.lastError : undefined) : job.lastError,
            totalRuns: summary ? summary.totalRuns : job.totalRuns,
            totalFailures: summary ? summary.totalFailures : job.totalFailures
        };
    }
}

/**
 * The fields of a `ctx.log` call written as text then one plain object, or
 * undefined for any other mix. Exported for tests.
 */
export function trailingFields(args: unknown[]): Record<string, unknown> | undefined {
    if (args.length < 2) return undefined;
    const last = args[args.length - 1];
    if (!last || typeof last !== "object" || Array.isArray(last) || last instanceof Error) return undefined;
    if (Object.getPrototypeOf(last) !== Object.prototype && Object.getPrototypeOf(last) !== null) return undefined;
    if (!args.slice(0, -1).every((a) => typeof a === "string")) return undefined;
    return Object.fromEntries(Object.entries(last));
}

/** Results up to this size (as JSON) ride on the run's log line; larger ones stay in `cron_logs`. */
const MAX_RESULT_FIELD_BYTES = 2048;

function smallResult(result: unknown): unknown {
    if (result === undefined || result === null) return undefined;
    try {
        const json = JSON.stringify(result);
        return json !== undefined && json.length <= MAX_RESULT_FIELD_BYTES ? result : undefined;
    } catch {
        return undefined;
    }
}
