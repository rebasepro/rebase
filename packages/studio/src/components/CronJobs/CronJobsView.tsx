
import React, { useState, useEffect, useRef } from "react";
import {
    Alert,
    AlertCircleIcon,
    Button,
    ClockIcon,
    Card,
    CheckCircleIcon,
    ChevronDownIcon,
    Chip,
    CircularProgress,
    cls,
    defaultBorderMixin,
    HistoryIcon,
    IconButton,
    iconSize,
    Paper,
    PauseIcon,
    PlayIcon,
    RefreshCwIcon,
    Tab,
    Tabs,
    Typography
} from "@corabase/ui";
import { DbCronJobsPanel } from "./DbCronJobsPanel";
import { useCorabaseClient, useSnackbarController, useTranslation } from "@corabase/app";
import type { CronJobListing, CronJobStatus, CronJobLogEntry, RejectedCronJob } from "@corabase/types";
import type { CorabaseClient } from "@corabase/types";

import { classifyLoadFailure, type LoadFailure } from "../load-failure";
import { LoadFailureView } from "../load-failure-view";

function formatDuration(ms: number): string {
    if (ms < 1000) return `${ms}ms`;
    if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
    return `${(ms / 60000).toFixed(1)}m`;
}

/** `iso` relative to now, in `language`: "in 5 min", "2 hr. ago"; a date past a day. */
function formatRelative(iso: string | undefined, language: string): string {
    if (!iso) return "—";
    const d = new Date(iso);
    const diff = d.getTime() - Date.now();
    const abs = Math.abs(diff);
    if (abs >= 86400000) return d.toLocaleString(language);
    const relative = new Intl.RelativeTimeFormat(language, { style: "short", numeric: "auto" });
    return abs < 3600000
        ? relative.format(Math.round(diff / 60000), "minute")
        : relative.format(Math.round(diff / 3600000), "hour");
}

/** What the listing says did not become a job — see {@link CronLoadProblems}. */
interface CronProblems {
    rejected: RejectedCronJob[];
    /** Cron files that failed to load: `skipped` counts these and the refused jobs together. */
    filesFailed: number;
}

function problemsOf(listing: CronJobListing): CronProblems {
    const rejected = listing.rejected ?? [];
    return { rejected, filesFailed: Math.max(0, (listing.skipped ?? 0) - rejected.length) };
}

/**
 * The cron files that failed to load and the jobs the scheduler refused. None
 * of them is scheduled, and none is in the list: without this a refused job
 * was simply absent, and a project whose only job was refused read "No cron
 * jobs registered".
 */
function CronLoadProblems({ problems }: { problems: CronProblems }) {
    const { t } = useTranslation();
    if (problems.rejected.length === 0 && problems.filesFailed === 0) return null;
    return (
        <Alert color="error">
            <div className="flex flex-col gap-2">
                {problems.rejected.map(job => (
                    <div key={job.id} className="flex flex-col">
                        <Typography variant="body2" className="text-[13px] font-semibold">
                            {t("studio_cron_job_refused", { job: job.name })}
                        </Typography>
                        <Typography variant="caption" className="font-mono text-[12px] break-words">
                            {job.schedule} — {job.reason}
                        </Typography>
                    </div>
                ))}
                {problems.filesFailed > 0 && (
                    <Typography variant="body2" className="text-[13px]">
                        {t("studio_cron_files_failed", { count: problems.filesFailed })}
                    </Typography>
                )}
            </div>
        </Alert>
    );
}

const stateColors: Record<string, string> = {
    idle: "bg-emerald-500",
running: "bg-blue-500",
success: "bg-emerald-500",
    error: "bg-red-500",
disabled: "bg-surface-400"
};

export function CronJobsView() {
    const [tab, setTab] = useState<"scheduler" | "zero-code">("scheduler");
    const { t } = useTranslation();
    return (
        <div className="flex flex-col h-full w-full overflow-hidden">
            <Tabs
                value={tab}
                onValueChange={(v) => { if (v === "scheduler" || v === "zero-code") setTab(v); }}
                variant="boxy"
                className="border-b border-hairline px-4 bg-surface-sheet shrink-0"
            >
                <Tab value="scheduler">{t("studio_cron_tab_scheduler")}</Tab>
                <Tab value="zero-code">{t("studio_cron_tab_db")}</Tab>
            </Tabs>
            <div className="flex-1 min-h-0 overflow-hidden">
                {tab === "scheduler" ? <CronSchedulerMonitorView /> : <DbCronJobsPanel />}
            </div>
        </div>
    );
}

function CronSchedulerMonitorView() {
    const client = useCorabaseClient<CorabaseClient>();
    const snackbar = useSnackbarController();
    const { t, i18n } = useTranslation();
    const language = i18n?.language ?? "en";
    const [jobs, setJobs] = useState<CronJobStatus[]>([]);
    const [problems, setProblems] = useState<CronProblems>({ rejected: [], filesFailed: 0 });
    const [loading, setLoading] = useState(true);
    const [selectedId, setSelectedId] = useState<string | null>(null);
    const [logs, setLogs] = useState<CronJobLogEntry[]>([]);
    const [logsLoading, setLogsLoading] = useState(false);
    /**
     * Why the selected job's executions could not be read. Shown where the
     * list would be: an empty list reads as "this job has never run", and the
     * snackbar that used to carry the reason was gone in four seconds.
     */
    const [logsFailure, setLogsFailure] = useState<LoadFailure | null>(null);
    const [triggering, setTriggering] = useState<string | null>(null);
    /** Why the job listing failed, classified — see `load-failure.ts`. */
    const [failure, setFailure] = useState<LoadFailure | null>(null);

    // Refs so effects never re-fire due to identity changes
    const clientRef = useRef(client);
    clientRef.current = client;
    const snackbarRef = useRef(snackbar);
    snackbarRef.current = snackbar;
    // The job on screen now, for a read that ends after the selection moved:
    // its answer belongs to the job it was made for, not to the one shown.
    const selectedIdRef = useRef(selectedId);
    selectedIdRef.current = selectedId;

    // ── Fetch jobs on mount + poll every 15s ──
    useEffect(() => {
        let cancelled = false;

        async function load() {
            const c = clientRef.current;
            if (!c?.cron) {
                setLoading(false);
                return;
            }
            try {
                const res = await c.cron.listJobs();
                if (!cancelled) {
                    setJobs(res.jobs);
                    setProblems(problemsOf(res));
                    setFailure(null);
                }
            } catch (e: unknown) {
                // A snackbar over an empty list said "No Cron Jobs Registered"
                // about a project whose crons the caller may not read. This
                // view polls every 15s, so the toast is also gone long before
                // anyone looks.
                if (!cancelled) setFailure(classifyLoadFailure(e, { toolLevel: true }));
            } finally {
                if (!cancelled) setLoading(false);
            }
        }

        load();

        let timeoutId: ReturnType<typeof setTimeout> | null = null;

        const scheduleNext = () => {
            if (cancelled) return;
            timeoutId = setTimeout(async () => {
                if (document.visibilityState === "visible") {
                    await load();
                }
                scheduleNext();
            }, 15_000);
        };

        scheduleNext();

        const handleVisibility = () => {
            if (document.visibilityState === "visible") {
                load();
            }
        };
        document.addEventListener("visibilitychange", handleVisibility);

        return () => {
            cancelled = true;
            if (timeoutId) clearTimeout(timeoutId);
            document.removeEventListener("visibilitychange", handleVisibility);
        };
    }, []); // runs once

    // ── Fetch logs when selection changes ──
    useEffect(() => {
        if (!selectedId) {
            setLogs([]);
            setLogsFailure(null);
            return;
        }
        let cancelled = false;
        const c = clientRef.current;
        if (!c?.cron) return;

        setLogsLoading(true);
        setLogsFailure(null);
        c.cron.getJobLogs(selectedId, { limit: 25 })
            .then(res => { if (!cancelled) setLogs(res.logs); })
            .catch((e: unknown) => {
                if (cancelled) return;
                // Same reasoning as `refreshLogs`: an empty log list is a claim.
                setLogs([]);
                setLogsFailure(classifyLoadFailure(e));
            })
            .finally(() => { if (!cancelled) setLogsLoading(false); });

        return () => { cancelled = true; };
    }, [selectedId]);

    // ── Imperative helpers (not in any dep array) ──
    async function refreshJobs() {
        const c = clientRef.current;
        if (!c?.cron) return;
        try {
            const res = await c.cron.listJobs();
            setJobs(res.jobs);
            setProblems(problemsOf(res));
            setFailure(null);
        } catch (e: unknown) {
            // Swallowed before, which left the list showing whatever it last
            // held — or nothing — after a failed refresh. "No cron jobs" and
            // "could not read the cron jobs" are not the same statement, so the
            // reason stays on screen rather than passing through a snackbar.
            setFailure(classifyLoadFailure(e, { toolLevel: true }));
        }
    }

    async function refreshLogs(id: string) {
        const c = clientRef.current;
        if (!c?.cron) return;
        setLogsLoading(true);
        setLogsFailure(null);
        try {
            const res = await c.cron.getJobLogs(id, { limit: 25 });
            if (selectedIdRef.current !== id) return;
            setLogs(res.logs);
        } catch (e: unknown) {
            if (selectedIdRef.current !== id) return;
            // Clearing the list silently reads as "this job has never run".
            setLogs([]);
            setLogsFailure(classifyLoadFailure(e));
        }
        finally {
            if (selectedIdRef.current === id) setLogsLoading(false);
        }
    }

    const handleTrigger = async (id: string) => {
        const c = clientRef.current;
        if (!c?.cron) return;
        setTriggering(id);
        try {
            // The request returns when the run has ended, with how it went: a
            // run that threw is still a 200, so the log decides the toast.
            const { log } = await c.cron.triggerJob(id);
            const job = jobs.find(j => j.id === id)?.name ?? id;
            snackbarRef.current.open(log.success
                ? { type: "success", message: t("studio_cron_run_succeeded", { job }) }
                : { type: "error", message: t("studio_cron_run_failed", { job, error: log.error ?? "—" }) });
            await refreshJobs();
            if (selectedIdRef.current === id) refreshLogs(id);
        } catch (e: unknown) {
            snackbarRef.current.open({ type: "error",
message: e instanceof Error ? e.message : String(e) });
        } finally { setTriggering(null); }
    };

    const handleToggle = async (id: string, enabled: boolean) => {
        const c = clientRef.current;
        if (!c?.cron) return;
        try {
            await c.cron.toggleJob(id, enabled);
            snackbarRef.current.open({ type: "success",
message: enabled ? t("studio_cron_job_enabled") : t("studio_cron_job_paused") });
            await refreshJobs();
        } catch (e: unknown) {
            snackbarRef.current.open({ type: "error",
message: e instanceof Error ? e.message : String(e) });
        }
    };

    const selectedJob = jobs.find(j => j.id === selectedId);

    if (loading) return <div className="flex items-center justify-center h-full"><CircularProgress/></div>;

    if (failure) return (
        <LoadFailureView
            failure={failure}
            title={t("studio_cron_read_failed")}
            deniedTitle={t("studio_cron_denied_title")}
            deniedHint={t("studio_cron_denied_hint")}
            onRetry={refreshJobs}
        />
    );

    const hasProblems = problems.rejected.length > 0 || problems.filesFailed > 0;

    if (jobs.length === 0) return (
        <div className="flex flex-col items-center justify-center h-full gap-4 text-center p-8">
            <ClockIcon size={iconSize.medium} className="text-surface-300 dark:text-surface-600"/>
            {hasProblems ? (
                <div className="max-w-lg text-left">
                    <CronLoadProblems problems={problems}/>
                </div>
            ) : (
                <>
                    <Typography variant="h6" color="secondary">{t("studio_cron_empty_title")}</Typography>
                    <Typography variant="body2" color="disabled" className="max-w-md">
                        {t("studio_cron_empty_body")}
                    </Typography>
                </>
            )}
            <a
                href="https://corabase.dev/docs/backend/cron-jobs"
                target="_blank"
                rel="noreferrer"
                className="text-primary text-sm underline"
            >
                {t("studio_read_the_docs")}
            </a>
        </div>
    );

    return (
        <div className="flex h-full w-full overflow-hidden bg-surface-card">
            {/* ── Job List ── */}
            <div className={cls("flex flex-col w-[320px] min-w-[260px] border-r h-full bg-surface-sheet", defaultBorderMixin)}>
                <div className={cls("flex items-center justify-between px-4 h-[44px] shrink-0 border-b bg-surface-sheet", defaultBorderMixin)}>
                    <div className="flex items-center gap-2">
                        <ClockIcon size={iconSize.smallest} className="text-text-secondary dark:text-text-secondary-dark"/>
                        <Typography variant="subtitle2" className="font-semibold">{t("studio_tool_cron")}</Typography>
                        <Chip size="smallest" className="font-mono tabular-nums">{jobs.length}</Chip>
                    </div>
                    <IconButton aria-label={t("studio_cron_refresh")} size="small" onClick={refreshJobs} title={t("studio_cron_refresh")}><RefreshCwIcon size={iconSize.smallest}/></IconButton>
                </div>
                {hasProblems && (
                    <div className="p-2">
                        <CronLoadProblems problems={problems}/>
                    </div>
                )}
                <div className="flex-1 overflow-y-auto p-2 space-y-0.5">
                    {jobs.map(job => (
                        <div
                            key={job.id}
                            onClick={() => setSelectedId(job.id)}
                            className={cls(
                                "flex items-center gap-3 px-3 py-2 rounded-lg cursor-pointer transition-colors duration-150",
                                selectedId === job.id
                                    ? "bg-surface-active text-text-primary dark:text-text-primary-dark"
                                    : "hover:bg-surface-hover"
                            )}
                        >
                            <div className={cls("w-2 h-2 rounded-full shrink-0", stateColors[job.state] || "bg-surface-400")}/>
                            <div className="flex-1 min-w-0">
                                <Typography variant="body2" className="truncate font-medium text-[13px]">{job.name}</Typography>
                                <Typography variant="caption" color="secondary" className="truncate text-xs font-mono">{job.schedule}</Typography>
                            </div>
                            {job.state === "running" && <CircularProgress size="smallest"/>}
                        </div>
                    ))}
                </div>
            </div>

            {/* ── Detail Panel ── */}
            <div className="flex-1 flex flex-col min-w-0 h-full overflow-hidden">
                {!selectedJob ? (
                    <div className="flex items-center justify-center h-full">
                        <Typography variant="body2" color="disabled">{t("studio_cron_select_job")}</Typography>
                    </div>
                ) : (
                    <>
                        {/* Header */}
                        <div className={cls("flex items-center justify-between px-5 h-[44px] shrink-0 border-b bg-surface-sheet", defaultBorderMixin)}>
                            <div className="flex items-center gap-3 min-w-0">
                                <div className={cls("w-2.5 h-2.5 rounded-full", stateColors[selectedJob.state])}/>
                                <div className="min-w-0">
                                    <Typography variant="subtitle1" className="font-semibold truncate">{selectedJob.name}</Typography>
                                    {selectedJob.description && <Typography variant="caption" color="secondary" className="truncate">{selectedJob.description}</Typography>}
                                </div>
                            </div>
                            <div className="flex items-center gap-2 shrink-0">
                                <IconButton aria-label={selectedJob.enabled ? t("studio_cron_pause_job") : t("studio_cron_enable_job")} title={selectedJob.enabled ? t("studio_cron_pause_job") : t("studio_cron_enable_job")} size="small" onClick={() => handleToggle(selectedJob.id, !selectedJob.enabled)}>
                                    {selectedJob.enabled ? <PauseIcon size={iconSize.small}/> : <PlayIcon size={iconSize.smallest}/>}
                                </IconButton>
                                <Button
                                    size="small"
                                    color="primary"
                                    onClick={() => handleTrigger(selectedJob.id)}
                                    disabled={triggering === selectedJob.id}
                                    startIcon={triggering === selectedJob.id ? <CircularProgress size="smallest"/> : <PlayIcon size={iconSize.smallest}/>}
                                >
                                    {t("studio_cron_run_now")}
                                </Button>
                            </div>
                        </div>

                        {/* Stats Cards */}
                        <div className="px-5 py-4 bg-surface-sheet">
                            <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                                <StatCard label={t("studio_cron_schedule")} value={selectedJob.schedule} mono/>
                                <StatCard label={t("studio_cron_last_run")} value={formatRelative(selectedJob.lastRunAt, language)}/>
                                <StatCard label={t("studio_cron_next_run")} value={selectedJob.enabled ? formatRelative(selectedJob.nextRunAt, language) : t("studio_cron_paused")}/>
                                <StatCard label={t("studio_cron_duration")} value={selectedJob.lastDurationMs !== undefined ? formatDuration(selectedJob.lastDurationMs) : "—"}/>
                            </div>
                            <div className="grid grid-cols-3 gap-3 mt-3">
                                <StatCard label={t("studio_cron_status")} value={selectedJob.state.toUpperCase()} chipColor={selectedJob.state === "error" ? "red" : selectedJob.state === "disabled" ? "gray" : "green"}/>
                                <StatCard label={t("studio_cron_total_runs")} value={String(selectedJob.totalRuns)}/>
                                <StatCard label={t("studio_cron_failures")} value={String(selectedJob.totalFailures)} highlight={selectedJob.totalFailures > 0}/>
                            </div>
                            {selectedJob.lastError && (
                                <Alert color="error" outerClassName="mt-3">
                                    <Typography variant="caption" className="font-medium block">{t("studio_cron_last_error")}</Typography>
                                    <Typography variant="mono" className="text-xs break-all">{selectedJob.lastError}</Typography>
                                </Alert>
                            )}
                        </div>

                        {/* Logs Section */}
                        <div className={cls("flex items-center justify-between px-5 py-2 border-y bg-surface-card", defaultBorderMixin)}>
                            <div className="flex items-center gap-2">
                                <HistoryIcon size={iconSize.smallest} className="text-surface-400"/>
                                <Typography variant="subtitle2" className="font-semibold text-[13px]">{t("studio_cron_execution_history")}</Typography>
                            </div>
                            <IconButton aria-label={t("studio_cron_refresh_logs")} size="small" onClick={() => refreshLogs(selectedJob.id)} title={t("studio_cron_refresh_logs")}><RefreshCwIcon size={iconSize.smallest}/></IconButton>
                        </div>
                        <div className="flex-1 overflow-y-auto">
                            {logsLoading ? (
                                <div className="flex justify-center p-8"><CircularProgress size="small"/></div>
                            ) : logsFailure ? (
                                <LoadFailureView
                                    failure={logsFailure}
                                    title={t("studio_cron_logs_read_failed")}
                                    deniedTitle={t("studio_cron_logs_denied_title")}
                                    deniedHint={t("studio_cron_denied_hint")}
                                    onRetry={() => refreshLogs(selectedJob.id)}
                                />
                            ) : logs.length === 0 ? (
                                <div className="flex items-center justify-center h-32">
                                    <Typography variant="body2" color="disabled">{t("studio_cron_no_executions")}</Typography>
                                </div>
                            ) : (
                                <div className="divide-y divide-hairline">
                                    {logs.map((log, idx) => (
                                        <LogRow key={idx} log={log}/>
                                    ))}
                                </div>
                            )}
                        </div>
                    </>
                )}
            </div>
        </div>
    );
}

function StatCard({ label, value, mono, chipColor, highlight }: {
    label: string; value: string; mono?: boolean; chipColor?: string; highlight?: boolean;
}) {
    return (
        <div className={cls("px-3 py-2 rounded-lg border bg-surface-card", defaultBorderMixin)}>
            <Typography variant="caption" color="secondary">{label}</Typography>
            <Typography variant="body2" className={cls(
                "mt-0.5 font-semibold text-[13px]",
                mono && "font-mono",
                highlight && "text-red-500 dark:text-red-400",
                chipColor === "red" && "text-red-500",
                chipColor === "green" && "text-emerald-500",
                chipColor === "gray" && "text-surface-400"
            )}>{value}</Typography>
        </div>
    );
}

/**
 * A run's `result` as `key: value` rows, when it is a plain object whose values
 * are all scalars — `{ synced: 42, skipped: 3 }`, the shape most jobs return.
 * `null` for anything else (an array, a nested object, a bare value), which
 * keeps the JSON: flattening a structure would hide its shape.
 */
function flatResultRows(result: unknown): Array<[string, string]> | null {
    if (result === null || typeof result !== "object" || Array.isArray(result)) return null;
    const entries = Object.entries(result);
    if (entries.length === 0) return null;
    const rows: Array<[string, string]> = [];
    for (const [key, value] of entries) {
        if (value === null) rows.push([key, "null"]);
        else if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") rows.push([key, String(value)]);
        else return null;
    }
    return rows;
}

function LogRow({ log }: { log: CronJobLogEntry }) {
    const { t } = useTranslation();
    const [expanded, setExpanded] = useState(false);
    const resultRows = log.result !== undefined ? flatResultRows(log.result) : null;
    const toggle = () => setExpanded(open => !open);
    return (
        <div className="px-5 py-2.5 hover:bg-surface-hover transition-colors">
            <div
                role="button"
                tabIndex={0}
                aria-expanded={expanded}
                className="flex items-center gap-3 cursor-pointer rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                onClick={toggle}
                onKeyDown={e => {
                    if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        toggle();
                    }
                }}
            >
                {log.success
                    ? <CheckCircleIcon size={iconSize.smallest} className="text-emerald-500 shrink-0"/>
                    : <AlertCircleIcon size={iconSize.smallest} className="text-red-500 shrink-0"/>}
                <div className="flex-1 min-w-0">
                    <Typography variant="caption" className="font-mono text-xs text-surface-500">{new Date(log.startedAt).toLocaleString()}</Typography>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                    {log.manual && <Chip size="smallest">{t("studio_cron_manual_run")}</Chip>}
                    <Typography variant="caption" className="font-mono text-xs">{formatDuration(log.durationMs)}</Typography>
                    <ChevronDownIcon size={iconSize.smallest} className={cls("transition-transform text-text-secondary dark:text-text-secondary-dark", expanded && "rotate-180")}/>
                </div>
            </div>
            {expanded && (
                <div className="mt-2 ml-6 space-y-2">
                    {log.error && (
                        <Alert color="error" size="small">
                            <Typography variant="mono" className="text-xs break-all">{log.error}</Typography>
                        </Alert>
                    )}
                    {log.logs.length > 0 && (
                        <div className="p-2 rounded bg-surface-sheet border border-hairline-strong max-h-40 overflow-auto">
                            {log.logs.map((line, i) => (
                                <div key={i} className="font-mono text-xs text-surface-600 dark:text-surface-400 leading-relaxed">{line}</div>
                            ))}
                        </div>
                    )}
                    {log.result !== undefined && (
                        <div className="p-2 rounded bg-surface-sheet border border-hairline-strong">
                            <Typography variant="caption" className="text-[10px] uppercase tracking-wider text-surface-400 mb-1 block">{t("studio_cron_result")}</Typography>
                            {resultRows ? (
                                <dl className="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-0.5">
                                    {resultRows.map(([key, value]) => (
                                        <React.Fragment key={key}>
                                            <Typography component="dt" variant="mono" color="secondary" className="text-xs">{key}</Typography>
                                            <Typography component="dd" variant="mono" className="text-xs break-all text-surface-700 dark:text-surface-300">{value}</Typography>
                                        </React.Fragment>
                                    ))}
                                </dl>
                            ) : (
                                <pre className="font-mono text-xs text-surface-600 dark:text-surface-400 whitespace-pre-wrap break-all">{JSON.stringify(log.result, null, 2)}</pre>
                            )}
                        </div>
                    )}
                </div>
            )}
        </div>
    );
}
