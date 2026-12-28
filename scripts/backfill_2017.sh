#!/usr/bin/env bash
# Resumable local 2-year batch historical backfill (2017-01 -> 2026-09) + full rebuild.
# Runs locally (NO GitHub Actions) with safe Ctrl-C interruption and per-batch R2 sync.
#
# Usage:
#   scripts/backfill_2017.sh                      # pull R2, run batches 1..5, full rebuild, push R2
#   scripts/backfill_2017.sh --from-batch 3       # resume starting at batch 3 (2021-01..2022-12)
#   scripts/backfill_2017.sh --batch 1            # run only batch 1 (and skip final rebuild)
#   scripts/backfill_2017.sh --rebuild-only       # skip batches; run final full rebuild + push
#   scripts/backfill_2017.sh --skip-pull          # skip initial R2 pull (if already pulled)
#   scripts/backfill_2017.sh --no-push            # do not push to R2 (local test/dry run)
#   scripts/backfill_2017.sh --force              # re-run batches already marked done in state file
#
# Credentials:
#   Reads R2 variables (CLOUDFLARE_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY,
#   R2_BUCKET, R2_MAX_BYTES) from local ./.env if present, else read-only from
#   /home/pwhuang/project/tw-stock-flow/.env (never modifies that repo).
#
# State & logs:
#   Stored under $HOME/.cache/tw-stock-flow/ (outside git and web/data/ so neither
#   git status nor rclone R2 sync is polluted).

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

SOURCE_ENV_FALLBACK="/home/pwhuang/project/tw-stock-flow/.env"
STATE_DIR="${BACKFILL_STATE_DIR:-$HOME/.cache/tw-stock-flow}"
mkdir -p "$STATE_DIR"
STATE_FILE="${BACKFILL_STATE_FILE:-$STATE_DIR/backfill_2017.state}"
LOG="${BACKFILL_LOG:-$STATE_DIR/backfill_2017.log}"
LOCK="$STATE_DIR/backfill_2017.lock"

BATCHES=(
  "2017-01:2018-12"
  "2019-01:2020-12"
  "2021-01:2022-12"
  "2023-01:2024-12"
  "2025-01:2026-09"
)

FROM_BATCH=1
ONLY_BATCH=0
REBUILD_ONLY=0
SKIP_PULL=0
NO_PUSH=0
FORCE=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --from-batch)   FROM_BATCH="$2"; shift 2 ;;
    --batch)        ONLY_BATCH="$2"; shift 2 ;;
    --rebuild-only) REBUILD_ONLY=1; shift ;;
    --skip-pull)    SKIP_PULL=1; shift ;;
    --no-push)      NO_PUSH=1; shift ;;
    --force)        FORCE=1; shift ;;
    -h|--help)      grep '^#' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *)              echo "backfill_2017.sh: unknown option: $1" >&2; exit 2 ;;
  esac
done

say() {
  local line="[$(date '+%F %T')] $*"
  printf '%s\n' "$line" | tee -a "$LOG"
}

# Load ONLY R2 credentials from local .env or fallback .env (read-only).
load_r2_env() {
  local env_file=""
  if [[ -f "$ROOT/.env" ]]; then
    env_file="$ROOT/.env"
  elif [[ -f "$SOURCE_ENV_FALLBACK" ]]; then
    env_file="$SOURCE_ENV_FALLBACK"
  fi
  local name val
  for name in CLOUDFLARE_ACCOUNT_ID R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY R2_BUCKET R2_MAX_BYTES; do
    val="${!name:-}"
    if [[ -z "$val" && -n "$env_file" ]]; then
      val="$(sed -n "s/^${name}=//p" "$env_file" | tail -n 1)"
      val="${val%\"}"; val="${val#\"}"
    fi
    if [[ -n "$val" ]]; then
      export "$name=$val"
    fi
  done
}

# Resolve python3 with `requests` installed.
resolve_python() {
  local cand
  for cand in "${PYTHON:-}" /usr/bin/python3 "$(command -v python3 || true)" "$ROOT/.venv/bin/python"; do
    [[ -n "$cand" && -x "$cand" ]] || continue
    if "$cand" -c 'import requests' >/dev/null 2>&1; then
      printf '%s' "$cand"
      return 0
    fi
  done
  echo "backfill_2017.sh: no python3 with 'requests' found; set PYTHON=/path/to/python3" >&2
  exit 1
}

resolve_node() {
  local n="${NODE:-$(command -v node || ls -1d "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -V | tail -n 1 || true)}"
  [[ -n "$n" && -x "$n" ]] || { echo "backfill_2017.sh: node not found; set NODE=/path/to/node" >&2; exit 1; }
  printf '%s' "$n"
}

PYTHON="$(resolve_python)"
NODE="$(resolve_node)"
export RCLONE="${RCLONE:-$HOME/.local/bin/rclone}"
[[ -x "$RCLONE" ]] || RCLONE="$(command -v rclone || true)"
[[ -n "$RCLONE" && -x "$RCLONE" ]] || { echo "backfill_2017.sh: rclone not found" >&2; exit 1; }

load_r2_env
if (( ! SKIP_PULL || ! NO_PUSH )); then
  for v in CLOUDFLARE_ACCOUNT_ID R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY; do
    [[ -n "${!v:-}" ]] || { echo "backfill_2017.sh: $v not set and not found in .env" >&2; exit 1; }
  done
fi

# Single-instance lock
exec 9>"$LOCK"
if ! flock -n 9; then
  echo "backfill_2017.sh: another backfill run holds $LOCK; aborting" >&2
  exit 1
fi

CURRENT_STEP="init"
on_interrupt() {
  say "INTERRUPTED during '$CURRENT_STEP'. Raw cache writes are atomic; re-run scripts/backfill_2017.sh to resume."
  exit 130
}
trap on_interrupt INT TERM

batch_done() {
  [[ -f "$STATE_FILE" ]] && grep -qxF "$1" "$STATE_FILE"
}

mark_done() {
  touch "$STATE_FILE"
  grep -qxF "$1" "$STATE_FILE" || printf '%s\n' "$1" >>"$STATE_FILE"
}

say "=== backfill_2017.sh start (python=$PYTHON, node=$NODE, rclone=$RCLONE) ==="
say "    log=$LOG  state=$STATE_FILE"

# Step 1: Pull full R2 state first so we never clobber existing caches or outputs.
if (( ! SKIP_PULL )); then
  CURRENT_STEP="r2_pull"
  say "[PULL] scripts/r2_sync.sh pull"
  scripts/r2_sync.sh pull 2>&1 | tee -a "$LOG"
fi

# Step 2: 2-year batch backfill (populates web/data/raw/ without truncating stocks/*.js).
if (( ! REBUILD_ONLY )); then
  for idx in "${!BATCHES[@]}"; do
    num=$((idx + 1))
    range="${BATCHES[$idx]}"
    b_start="${range%:*}"
    b_end="${range#*:}"
    tag="batch-${num}:${range}"

    if (( ONLY_BATCH > 0 && num != ONLY_BATCH )); then
      continue
    fi
    if (( ONLY_BATCH == 0 && num < FROM_BATCH )); then
      say "[SKIP] $tag (< --from-batch $FROM_BATCH)"
      continue
    fi
    if (( ! FORCE )) && batch_done "$tag"; then
      say "[DONE] $tag already completed in $STATE_FILE (use --force to re-run)"
      continue
    fi

    CURRENT_STEP="$tag"
    say "[START] $tag ($b_start -> $b_end)"

    # 2a. 2-thread host-isolated fetch/upgrade of all 12 daily TWSE+TPEx tables into web/data/raw/
    say "  [$tag] fetch_stocks.py --fetch-only --start $b_start --end $b_end --backfill-days 1000 --upgrade-cache"
    "$PYTHON" pipeline/fetch_stocks.py --fetch-only \
      --start "$b_start" --end "$b_end" \
      --backfill-days 1000 --upgrade-cache 2>&1 | tee -a "$LOG"

    # 2b. Monthly + market-level endpoints (TPEX_INDEX_OHLC_M, TPEX_INDEX, TAIFEX_FUT, BFI82U, MI_MARGN)
    say "  [$tag] fetch_data.py --start $b_start --end $b_end --backfill-days 1000 --upgrade-cache"
    "$PYTHON" pipeline/fetch_data.py \
      --start "$b_start" --end "$b_end" \
      --backfill-days 1000 --upgrade-cache 2>&1 | tee -a "$LOG"

    # 2c. Sync raw cache ONLY to R2 after each batch (--raw-only never touches live
    # taiex-daily.* / stocks/*.js on R2; --margin skips untouched DJ_ZCO/TDCC trees)
    if (( ! NO_PUSH )); then
      say "  [$tag] scripts/r2_sync.sh push --raw-only --margin --remote-size"
      scripts/r2_sync.sh push --raw-only --margin --remote-size 2>&1 | tee -a "$LOG"
    fi

    mark_done "$tag"
    say "[COMPLETE] $tag"
  done
fi

if (( ONLY_BATCH > 0 )); then
  say "=== --batch $ONLY_BATCH finished (skipping final full rebuild) ==="
  exit 0
fi

# Step 3: Pull any new daily raw caches pushed by CI during the multi-hour batch
# run, then do a full rebuild from cache (taiex-daily, stocks, screener,
# margin-call, market-pulse, market-backtest).
if (( ! SKIP_PULL && ! REBUILD_ONLY )); then
  CURRENT_STEP="pre_rebuild_r2_pull"
  say "[PULL] scripts/r2_sync.sh pull (refresh any new daily sessions before final rebuild)"
  scripts/r2_sync.sh pull 2>&1 | tee -a "$LOG"
fi

CURRENT_STEP="final_rebuild"
say "[REBUILD] Full rebuild from 2017-01 -> latest (cache only)"
"$PYTHON" pipeline/fetch_data.py --rebuild --start 2017-01 2>&1 | tee -a "$LOG"
"$PYTHON" pipeline/fetch_stocks.py --rebuild --start 2017-01 2>&1 | tee -a "$LOG"
"$NODE" pipeline/build_market_backtest.js 2>&1 | tee -a "$LOG"

# Step 4: Final full R2 push
if (( ! NO_PUSH )); then
  CURRENT_STEP="final_r2_push"
  say "[PUSH] scripts/r2_sync.sh push --remote-size"
  scripts/r2_sync.sh push --remote-size 2>&1 | tee -a "$LOG"
fi

say "=== backfill_2017.sh ALL DONE ==="
