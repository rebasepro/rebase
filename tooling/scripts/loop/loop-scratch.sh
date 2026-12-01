#!/usr/bin/env bash
# The one place the loop's heavy, throwaway files live, and the only thing that
# deletes them. Reports and state stay in ~/.rebase-audits/loop (kilobytes);
# scaffolds, installs, Verdaccio storage and gate logs go here, so clearing disk
# never has to touch the reports.
#
#   tooling/scripts/loop/loop-scratch.sh new <job>      reap, check free disk, print a fresh run dir
#   tooling/scripts/loop/loop-scratch.sh done <dir>     delete one run dir (keeps nothing)
#   tooling/scripts/loop/loop-scratch.sh keep-log <file> <name>
#                                                  gzip one log into ~/.rebase-audits/loop/logs/
#   tooling/scripts/loop/loop-scratch.sh reap           apply every limit below now
#   tooling/scripts/loop/loop-scratch.sh du             what the loop holds on disk
#
# Limits (each one enforced by `reap`, which `new` runs first):
#   - a run dir older than 24 h is deleted, whichever job made it and however it ended
#   - run dirs together over CORABASE_LOOP_SCRATCH_CAP_GB (8) lose the oldest first
#   - the shared package caches over CORABASE_LOOP_CACHE_CAP_GB (4) are emptied
#   - kept logs older than 7 days and reports older than 45 days are deleted
#   - `new` refuses (exit 3) when the disk has under CORABASE_LOOP_MIN_FREE_GB (20)
#     free after reaping: the job writes a SKIPPED report instead of filling it
#
# Root: CORABASE_LOOP_SCRATCH, default ~/Library/Caches/corabase-loop. Its
# cache/ holds the pnpm store and npm cache the scaffolds share, so a run's
# node_modules are hard links into one store rather than a fresh copy.
set -uo pipefail

ROOT="${CORABASE_LOOP_SCRATCH:-$HOME/Library/Caches/corabase-loop}"
RUNS="$ROOT/runs"
CACHE="$ROOT/cache"
REPORTS="$HOME/.rebase-audits/loop"
LOGS="$REPORTS/logs"
SCRATCH_CAP_GB="${CORABASE_LOOP_SCRATCH_CAP_GB:-8}"
CACHE_CAP_GB="${CORABASE_LOOP_CACHE_CAP_GB:-4}"
MIN_FREE_GB="${CORABASE_LOOP_MIN_FREE_GB:-20}"

kb() { du -sk "$1" 2>/dev/null | cut -f1; }
free_gb() { df -k "$HOME" | awk 'NR==2 {print int($4 / 1048576)}'; }
human() { du -sh "$1" 2>/dev/null | cut -f1; }

# Only ever delete a direct child of $RUNS (or the caches) — never a path built
# from something empty.
rm_run() {
    local d="$1"
    case "$d" in "$RUNS"/?*) ;; *) echo "refusing to delete $d (not a run dir under $RUNS)" >&2; return 2 ;; esac
    [ "$(dirname "$d")" = "$RUNS" ] || { echo "refusing to delete $d (not a direct child of $RUNS)" >&2; return 2; }
    # pnpm and Verdaccio leave read-only files; make them writable before deleting.
    chmod -R u+w "$d" 2>/dev/null
    rm -rf "$d"
}

reap() {
    mkdir -p "$RUNS" "$CACHE" "$LOGS"
    local d
    # 1. age: nothing in runs/ survives a day.
    find "$RUNS" -mindepth 1 -maxdepth 1 -type d -mmin +1440 -print 2>/dev/null | while read -r d; do
        echo "reap: $(human "$d") $(basename "$d") (older than 24 h)"
        rm_run "$d"
    done
    # 2. size: oldest first until under the cap.
    local cap_kb=$((SCRATCH_CAP_GB * 1048576))
    while [ "$(kb "$RUNS")" -gt "$cap_kb" ]; do
        d="$(ls -1tr "$RUNS" 2>/dev/null | head -1)"
        [ -n "$d" ] || break
        echo "reap: $(human "$RUNS/$d") $d (runs over ${SCRATCH_CAP_GB} GiB)"
        rm_run "$RUNS/$d"
    done
    # 3. shared caches: empty them when over their cap (they refill on the next install).
    if [ "$(kb "$CACHE")" -gt $((CACHE_CAP_GB * 1048576)) ]; then
        echo "reap: $(human "$CACHE") shared caches (over ${CACHE_CAP_GB} GiB), emptied"
        chmod -R u+w "$CACHE" 2>/dev/null
        rm -rf "${CACHE:?}"/*
    fi
    # 4. kept logs a week, reports six weeks. state/, OPEN.md and RULES.md are never touched.
    find "$LOGS" -type f -mtime +7 -delete 2>/dev/null
    find "$REPORTS" -maxdepth 1 -type f -name '20*.md' -mtime +45 -delete 2>/dev/null
}

cmd="${1:-}"
case "$cmd" in
    new)
        job="${2:-}"
        [[ "$job" =~ ^[a-z0-9][a-z0-9-]*$ ]] || { echo "usage: $0 new <job> (lowercase, dashes)" >&2; exit 2; }
        reap >&2
        f="$(free_gb)"
        if [ "$f" -lt "$MIN_FREE_GB" ]; then
            echo "SKIPPED: only ${f} GiB free on disk (the loop needs ${MIN_FREE_GB}); loop scratch holds $(human "$ROOT")" >&2
            exit 3
        fi
        d="$RUNS/$job-$(date +%Y%m%d-%H%M%S)"
        mkdir -p "$d"
        echo "$d"
        ;;
    done)
        rm_run "${2:-}" && echo "deleted ${2:-}"
        ;;
    keep-log)
        src="${2:-}"; name="${3:-}"
        [ -f "$src" ] && [[ "$name" =~ ^[A-Za-z0-9._-]+$ ]] || { echo "usage: $0 keep-log <file> <name>" >&2; exit 2; }
        mkdir -p "$LOGS"
        gzip -c "$src" > "$LOGS/$name.gz" && echo "$LOGS/$name.gz"
        ;;
    reap)
        reap
        ;;
    du)
        mkdir -p "$RUNS" "$CACHE"
        echo "loop scratch: $(human "$ROOT") at $ROOT (runs $(human "$RUNS"), shared caches $(human "$CACHE"))"
        ls -1 "$RUNS" 2>/dev/null | while read -r d; do echo "  $(human "$RUNS/$d") $d"; done
        echo "loop reports: $(human "$REPORTS") at $REPORTS"
        echo "disk free: $(free_gb) GiB"
        ;;
    *)
        sed -n '2,25p' "$0"; exit 2 ;;
esac
