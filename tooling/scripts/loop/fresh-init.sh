#!/usr/bin/env bash
# The documented first run of a new Corabase project, timed step by step.
#
#   tooling/scripts/loop/fresh-init.sh <scratch-dir> [options]
#
#     --cli <spec>       package spec to run init from (default @corabase/cli@latest)
#     --pm pnpm|npm      pnpm dlx … / npx … (default pnpm)
#     --registry <url>   serve packages from this registry (a local Verdaccio);
#                        HOME is isolated under <scratch-dir> either way
#     --keep             leave `cora dev` running and the project on disk (for
#                        browser checks); stop it later with: fresh-init.sh <scratch-dir> --stop
#     --stop             stop a run left with --keep, delete its project, and exit
#
# <scratch-dir> comes from `tooling/scripts/loop/loop-scratch.sh new fresh-init`. On
# exit the project and the isolated HOME are deleted (only logs/ stays, and
# loop-scratch.sh reaps that within a day); the pnpm store is shared across runs.
#
# Steps, as website/src/content/docs/docs/getting-started/quickstart.md and
# init's own "Next steps" tell a new user: init (interactive, every default
# taken) → install → dev (managed PGlite, no DATABASE_URL) → seed → add a table
# the documented way → generate the SDK + run the example → build → doctor.
#
# Never inside the repository: <scratch-dir> must be outside it (installs are GBs).
# Telemetry is disabled for every command (CORABASE_TELEMETRY_DISABLED=1), so loop
# runs never reach the analytics warehouse.
#
# Exit status is non-zero when any step fails. The last lines are a timings
# table and the warning counts the noise check reads.
set -uo pipefail

DIR="${1:-}"
[ -n "$DIR" ] || { sed -n '2,28p' "$0"; exit 2; }
shift
CLI_SPEC="@corabase/cli@latest"
PM="pnpm"
REGISTRY=""
KEEP=0
STOP=0
while [ $# -gt 0 ]; do
    case "$1" in
        --cli) CLI_SPEC="$2"; shift 2 ;;
        --pm) PM="$2"; shift 2 ;;
        --registry) REGISTRY="$2"; shift 2 ;;
        --keep) KEEP=1; shift ;;
        --stop) STOP=1; shift ;;
        *) echo "unknown option: $1" >&2; exit 2 ;;
    esac
done

REPO="$(cd "$(dirname "$0")/../../.." && pwd -P)"
mkdir -p "$DIR"
DIR="$(cd "$DIR" && pwd -P)"
case "$DIR/" in "$REPO"/*) echo "refusing: $DIR is inside the repository" >&2; exit 2 ;; esac

APP="$DIR/my-app"
LOGS="$DIR/logs"
PIDFILE="$DIR/dev.pid"
mkdir -p "$LOGS" "$DIR/home"
REAL_HOME="$HOME"

export HOME="$DIR/home"
# Package caches are shared across runs (loop-scratch.sh caps them), so an install is
# hard links into one store instead of a fresh multi-GB copy per run. HOME stays
# isolated: no CLI config, credentials or global installs carry over.
LOOP_CACHE="${CORABASE_LOOP_SCRATCH:-$REAL_HOME/Library/Caches/corabase-loop}/cache"
mkdir -p "$LOOP_CACHE"
export npm_config_store_dir="$LOOP_CACHE/pnpm-store"
export npm_config_cache_dir="$LOOP_CACHE/pnpm-cache"
export npm_config_cache="$LOOP_CACHE/npm"
export CORABASE_TELEMETRY_DISABLED=1
export CI=""   # init must see an interactive run, as a user's terminal is
if [ -n "$REGISTRY" ]; then
    export npm_config_registry="$REGISTRY"
    printf 'registry=%s\n' "$REGISTRY" > "$HOME/.npmrc"
fi

strip() { sed 's/\x1b\[[0-9;?]*[a-zA-Z]//g' | tr '\r' '\n'; }

stop_dev() {
    if [ -f "$PIDFILE" ]; then
        local pid
        pid="$(cat "$PIDFILE")"
        kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true
        for _ in $(seq 20); do kill -0 "$pid" 2>/dev/null || break; sleep 0.5; done
        kill -KILL -- "-$pid" 2>/dev/null || true
        rm -f "$PIDFILE"
    fi
    # The managed database is a detached daemon `dev` reuses; it outlives dev.
    if [ -d "$APP" ]; then (cd "$APP" && $PM exec cora db stop >/dev/null 2>&1 || true); fi
}

# The project and the isolated HOME are GBs; only logs/ (kilobytes) outlives the
# run. Runs on every exit — a failed step, Ctrl-C, a kill — unless --keep.
cleanup() {
    stop_dev
    chmod -R u+w "$APP" "$DIR/home" 2>/dev/null
    rm -rf "$APP" "$DIR/home" "$PIDFILE"
}

if [ "$STOP" = 1 ]; then cleanup; echo "stopped; $APP and $DIR/home deleted, logs kept in $LOGS"; exit 0; fi
if [ "$KEEP" = 0 ]; then
    trap cleanup EXIT
    trap 'exit 130' INT
    trap 'exit 143' TERM
fi

declare -a STEP_NAMES=() STEP_SECS=() STEP_RESULTS=()
FAILED=0
record() { STEP_NAMES+=("$1"); STEP_SECS+=("$2"); STEP_RESULTS+=("$3"); [ "$3" = ok ] || FAILED=1; }

# run_step <name> <command…>: run in $APP (or $DIR before init), log, time.
run_step() {
    local name="$1"; shift
    local start end status
    start=$(date +%s)
    ( cd "$([ -d "$APP" ] && echo "$APP" || echo "$DIR")" && "$@" ) > "$LOGS/$name.log" 2>&1
    status=$?
    end=$(date +%s)
    record "$name" "$((end - start))" "$([ $status = 0 ] && echo ok || echo "FAIL($status)")"
    echo "── $name: $([ $status = 0 ] && echo ok || echo "FAILED ($status)") in $((end - start))s (log: $LOGS/$name.log)"
    return $status
}

# ── 1. init, interactively, taking every default (Enter every 2s) ──────────
rm -rf "$APP"
if [ "$PM" = pnpm ]; then INIT=(pnpm dlx "$CLI_SPEC" init my-app); else INIT=(npx -y "$CLI_SPEC" init my-app); fi
# The feeder dies of SIGPIPE once init exits; the status that counts is init's.
init_cmd() {
    (for _ in $(seq 150); do sleep 2; printf '\r'; done) 2>/dev/null | script -q /dev/null "${INIT[@]}"
    return "${PIPESTATUS[1]}"
}
run_step init init_cmd || { echo "init failed"; }
[ -d "$APP" ] || { echo "no project was created"; strip < "$LOGS/init.log" | tail -30; exit 1; }
if [ -n "$REGISTRY" ]; then printf '\nregistry=%s\n' "$REGISTRY" >> "$APP/.npmrc"; fi

# ── 2. install, as the quickstart says ─────────────────────────────────────
run_step install "$PM" install

# ── 3. dev: managed PGlite, both servers, wait for the banner ──────────────
start=$(date +%s)
set -m
( cd "$APP" && exec "$PM" run dev ) > "$LOGS/dev.log" 2>&1 &
echo $! > "$PIDFILE"
set +m
for _ in $(seq 180); do
    grep -q "Corabase is ready" "$LOGS/dev.log" && break
    kill -0 "$(cat "$PIDFILE")" 2>/dev/null || break
    sleep 1
done
ADMIN_URL="$(strip < "$LOGS/dev.log" | grep -o 'Admin: http://[^ ]*' | head -1 | cut -d' ' -f2)"
API_URL="$(strip < "$LOGS/dev.log" | grep -o 'API:   http://[^ ]*' | head -1 | awk '{print $2}')"
health="$(curl -s -o /dev/null -w '%{http_code}' "$API_URL/health" 2>/dev/null)"
admin="$(curl -s -o /dev/null -w '%{http_code}' "$ADMIN_URL" 2>/dev/null)"
if [ -n "$API_URL" ] && [ "$health" = 200 ] && [ "$admin" = 200 ]; then r=ok; else r="FAIL(health=$health admin=$admin)"; fi
record dev "$(( $(date +%s) - start ))" "$r"
echo "── dev: $r in $(( $(date +%s) - start ))s — Admin $ADMIN_URL · API $API_URL"

# ── 4. seed (init's "Once it is running" step 1) ──────────────────────────
run_step seed "$PM" run seed

# ── 5. add a table the documented way; boot creates it ────────────────────
start=$(date +%s)
cat > "$APP/backend/schema/products.ts" <<'EOF'
import { defineTable, col } from "@corabase/server/schema";

export const products = defineTable("products", {
    columns: {
        id:          col.uuid().primaryKey().defaultRandom(),
        name:        col.text().notNull(),
        price:       col.numeric().notNull().validate({ min: 0 }),
        description: col.text(),
        active:      col.boolean().default(true),
        createdAt:   col.timestamp({ withTimezone: true }).onCreateNow(),
    },
    // Takes the defaultRls the scaffold's index.ts exports: everyone reads, admins write.
    rls: "inherit",
});
EOF
printf '\nexport { products } from "./products";\n' >> "$APP/backend/schema/index.ts"
SERVICE_KEY="$(grep '^CORABASE_SERVICE_KEY=' "$APP/.env" | cut -d= -f2-)"
code=000
for _ in $(seq 90); do
    code="$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $SERVICE_KEY" "$API_URL/api/data/products" 2>/dev/null)"
    [ "$code" = 200 ] && break
    sleep 1
done
record add-table "$(( $(date +%s) - start ))" "$([ "$code" = 200 ] && echo ok || echo "FAIL(GET products=$code)")"
echo "── add-table: GET /api/data/products → $code in $(( $(date +%s) - start ))s"

# ── 6. typed SDK + the example script that queries it ─────────────────────
run_step generate-sdk "$PM" run generate:sdk
grep -q "products" "$APP/generated/sdk/database.types.ts" || record sdk-has-products 0 "FAIL(no products in generated types)"
run_step example "$PM" run example

# ── 7. build, 8. doctor ───────────────────────────────────────────────────
restarts_before="$(strip < "$LOGS/dev.log" | grep -c 'Restarting' || true)"
run_step build "$PM" run build
sleep 2
restarts_after="$(strip < "$LOGS/dev.log" | grep -c 'Restarting' || true)"
# A build changes no table, so the dev backend running beside it must not
# restart (it did on every build until 2026-12-01: an identical rewrite of
# schema.generated.ts, which `tsx watch` imports).
record build-keeps-dev 0 "$([ "$restarts_after" = "$restarts_before" ] && echo ok || echo "FAIL(dev restarted $((restarts_after - restarts_before))x)")"
run_step doctor "$PM" exec cora doctor

if [ "$KEEP" = 1 ]; then
    echo "dev left running (pid $(cat "$PIDFILE")): Admin $ADMIN_URL · API $API_URL — stop and delete with: $0 $DIR --stop"
fi

# ── noise check + timings ─────────────────────────────────────────────────
echo
echo "noise:"
echo "  init warnings:  $(strip < "$LOGS/init.log" | grep -ciE 'warn|deprecated|ERR_' || true)"
echo "  dev WARN lines: $(strip < "$LOGS/dev.log" | grep -c 'WARN' || true)"
strip < "$LOGS/dev.log" | grep 'WARN' | sed 's/^ *//' | sort | uniq -c | sort -rn | head -10 | sed 's/^/    /'
echo "  dev ERROR lines: $(strip < "$LOGS/dev.log" | grep -cE 'ERROR|❌' || true)"
echo
printf '| %-16s | %6s | %s\n' step secs result
printf '|------------------|--------|--------\n'
for i in "${!STEP_NAMES[@]}"; do
    printf '| %-16s | %6s | %s\n' "${STEP_NAMES[$i]}" "${STEP_SECS[$i]}" "${STEP_RESULTS[$i]}"
done
exit $FAILED
