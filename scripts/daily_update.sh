#!/usr/bin/env bash
# Refresh the TAIEX dataset unattended. Written for cron, safe to run by hand.
#
# Usage:
#   scripts/daily_update.sh                  Incremental fetch, append to fetch.log
#   scripts/daily_update.sh --start 2026-01  Narrow the fetch window (see pipeline/fetch_data.py)
#   scripts/daily_update.sh --bundle         Also rebuild dist/taiex-atlas-standalone.html
#   scripts/daily_update.sh --commit         git-commit the data files if they changed
#   scripts/daily_update.sh --deploy         Publish to Cloudflare Pages (see run.sh deploy)
#   scripts/daily_update.sh --margin-only    Stocks: patch in the newest margin only (no rebuild,
#                                           no backtest); for a run after margin is out (~20:45)
#   scripts/daily_update.sh --export         Refresh MOPS filings (pipeline/fetch_announcements.py),
#                                           then write the day's JSON summary into $DAILY_DATA_DIR
#                                           (pipeline/export_daily.py), commit and push it
#   scripts/daily_update.sh --mops-only      Skip the market and stock fetches; with --export, a
#                                           morning run that only adds the newest filings
#   scripts/daily_update.sh --quiet          Log only; do not echo progress to stdout
#
# Environment:
#   NODE    node for pipeline/build_market_backtest.js (default: node on PATH,
#           else the newest ~/.nvm version)
#   PYTHON  interpreter to use (default: python3 on PATH, else /usr/bin/python3).
#           It needs `requests`; both pythons on this box have it.
#   LOG     log file (default: <repo>/fetch.log, rotated at 5 MB, one .1 kept).
#   DAILY_DATA_DIR  for --export: a clone of the private daily-data repo whose
#           remote cron can push to without a prompt. Read from ./.env when
#           not set in the environment, so the crontab line needs no prefix.
#
# Cron only fires the script; every guard lives in here:
#   - flock, so a slow run can never overlap the next one
#   - absolute paths, so cron's near-empty PATH and $HOME-less env are harmless
#   - non-zero exit + a tail of the log on stderr, so cron mails you a real
#     error instead of failing silently
#
# The fetch is incremental (web/data/raw/ is a permanent response cache), so a
# normal weekday run is a handful of requests and finishes in seconds.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

LOG="${LOG:-$ROOT/fetch.log}"
LOCK="$ROOT/.daily_update.lock"
MAX_LOG_BYTES=$((5 * 1024 * 1024))

DO_BUNDLE=0
DO_COMMIT=0
DO_DEPLOY=0
DO_EXPORT=0
MARGIN_ONLY=0
MOPS_ONLY=0
QUIET=0
START_ARGS=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --bundle) DO_BUNDLE=1; shift ;;
    --commit) DO_COMMIT=1; shift ;;
    --deploy) DO_DEPLOY=1; shift ;;
    --export) DO_EXPORT=1; shift ;;
    --quiet)  QUIET=1; shift ;;
    --margin-only) MARGIN_ONLY=1; shift ;;
    --mops-only) MOPS_ONLY=1; shift ;;
    --start)  START_ARGS=(--start "$2"); shift 2 ;;
    -h|--help) grep '^#' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done

# Resolve an interpreter without relying on cron's PATH.
PYTHON="${PYTHON:-}"
if [[ -z "$PYTHON" && -x .venv/bin/python ]]; then
  PYTHON="$PWD/.venv/bin/python"
fi
if [[ -z "$PYTHON" ]]; then
  PYTHON="$(command -v python3 || true)"
fi
if [[ -z "$PYTHON" && -x /usr/bin/python3 ]]; then
  PYTHON=/usr/bin/python3
fi
if [[ -z "$PYTHON" ]]; then
  echo "daily_update.sh: no python3 found; set PYTHON=/path/to/python3" >&2
  exit 1
fi

# Rotate before writing so one runaway run cannot grow the log without bound.
if [[ -f "$LOG" ]] && (( $(stat -c %s "$LOG") > MAX_LOG_BYTES )); then
  mv -f "$LOG" "$LOG.1"
fi

say() {  # progress line: always logged, echoed unless --quiet
  printf '%s\n' "$*" >>"$LOG"
  (( QUIET )) || printf '%s\n' "$*"
  # Under GitHub Actions a WARNING line also becomes an annotation, shown on the
  # run page: the run itself stays green, so a log line alone goes unnoticed.
  if [[ "${GITHUB_ACTIONS:-}" == true && "$*" == "  WARNING: "* ]]; then
    local msg="$*"
    printf '::warning title=daily_update.sh::%s\n' "${msg#  WARNING: }"
  fi
}

fail() {  # cron mails whatever lands on stderr, so make it worth reading
  echo "daily_update.sh FAILED: $*" >&2
  echo "--- last 30 lines of $LOG ---" >&2
  tail -n 30 "$LOG" >&2 || true
  exit 1
}

# Non-blocking lock: if yesterday's cold start is still running, skip this tick
# rather than queue a second fetcher against the same cache and output files.
exec 9>"$LOCK"
if ! flock -n 9; then
  say "[$(date '+%F %T')] another daily_update.sh run holds the lock; skipping"
  exit 0
fi

say "[$(date '+%F %T')] update start (python: $PYTHON)"

if (( MOPS_ONLY )); then
  say "  --mops-only: market and stock fetches skipped"
elif ! "$PYTHON" pipeline/fetch_data.py "${START_ARGS[@]}" >>"$LOG" 2>&1; then
  fail "fetch_data.py exited non-zero"
fi

# The watchlist is optional; a failure here is reported but does not block the
# market-level refresh and deploy below.
if (( MOPS_ONLY )); then
  :
elif [[ -s config/stocks.txt ]] && (( MARGIN_ONLY )); then
  # The rest of each stock file was built by the last full run; only margin
  # was missing, so skip the rebuild and the backtest (it reads no margin).
  if "$PYTHON" pipeline/fetch_stocks.py --margin-only >>"$LOG" 2>&1; then
    say "  stock margin patched"
  else
    say "  WARNING: fetch_stocks.py --margin-only exited non-zero (see $LOG)"
    echo "daily_update.sh: fetch_stocks.py --margin-only failed; market data still updated" >&2
  fi
elif [[ -s config/stocks.txt ]]; then
  if "$PYTHON" pipeline/fetch_stocks.py >>"$LOG" 2>&1; then
    say "  watchlist stocks refreshed"
    # backtest.html's whole-market summary, rebuilt from the refreshed files.
    # Cron's PATH has no nvm, so fall back to the newest nvm node.
    NODE="${NODE:-$(command -v node || ls -1d "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -V | tail -n 1 || true)}"
    if [[ -n "$NODE" ]] && "$NODE" pipeline/build_market_backtest.js >>"$LOG" 2>&1; then
      say "  market backtest rebuilt"
    else
      say "  WARNING: build_market_backtest.js failed (see $LOG)"
      echo "daily_update.sh: build_market_backtest.js failed; backtest.html keeps its last summary" >&2
    fi
  else
    say "  WARNING: fetch_stocks.py exited non-zero (see $LOG)"
    echo "daily_update.sh: fetch_stocks.py failed; market data still updated" >&2
  fi
fi

if (( DO_BUNDLE && ! MOPS_ONLY )); then
  if ! "$PYTHON" pipeline/bundle.py >>"$LOG" 2>&1; then
    fail "bundle.py exited non-zero"
  fi
fi

# fetch_data.py writes the outputs even when a day is missing, so report what
# actually landed instead of assuming the run moved the series forward.
LATEST="$("$PYTHON" -c 'import json;d=json.load(open("web/data/taiex-daily.json"));print(d[-1]["date"], len(d))')" \
  || fail "could not read web/data/taiex-daily.json"
say "[$(date '+%F %T')] latest trading day ${LATEST% *} (${LATEST#* } rows)"

# A failed quote fetch is retried quietly on the next run, but until then that
# exchange's stock pages stay a session behind (fetch_stocks.py builds from the
# latest quotes). Say so, rather than leave it to one line deep in the log.
if (( ! MOPS_ONLY )) && [[ -s config/stocks.txt ]]; then
  if ! MISSING="$("$PYTHON" -c 'import sys; sys.path.insert(0, "pipeline"); import exchange_tables as t; print(*t.missing_quotes(sys.argv[1].replace("-", "")))' "${LATEST% *}" 2>>"$LOG")"; then
    say "  WARNING: could not check the quote cache for ${LATEST% *} (see $LOG)"
    MISSING=""
  fi
  for ex in $MISSING; do
    say "  WARNING: $ex quotes for ${LATEST% *} not fetched; its stock pages stay at the previous session until a later full run gets them (see $LOG)"
    echo "daily_update.sh: $ex quotes for ${LATEST% *} missing" >&2
  done
fi

if (( DO_COMMIT )); then
  if git diff --quiet -- web/data/taiex-daily.json web/data/taiex-daily.js; then
    say "  data unchanged; nothing to commit"
  else
    git add web/data/taiex-daily.json web/data/taiex-daily.js
    git commit -q -m "chore(data): refresh TAIEX daily dataset through ${LATEST% *}" \
      >>"$LOG" 2>&1 || fail "git commit failed"
    say "  committed refreshed data through ${LATEST% *}"
  fi
fi

# The daily-briefing feed. Runs after the stock refresh so the watchlist and
# screener rows are this session's. Every failure here is a warning: the site
# deploy below must not depend on a second repo.
export_daily() {
  local dir="${DAILY_DATA_DIR:-}" as_of
  # Only this one key: the rest of .env (deploy credentials) stays out of
  # this step's environment.
  if [[ -z "$dir" && -f .env ]]; then
    dir="$(sed -n 's/^DAILY_DATA_DIR=//p' .env | tail -n 1)"
    dir="${dir%\"}"; dir="${dir#\"}"; dir="${dir/#\~/$HOME}"
  fi
  [[ -n "$dir" && -d "$dir/.git" ]] || { say "  WARNING: --export needs DAILY_DATA_DIR set to a git clone"; return 1; }
  # The filings the summary lists. Four requests; a source that is down is a
  # warning and the export still runs on what the store already holds.
  if "$PYTHON" pipeline/fetch_announcements.py >>"$LOG" 2>&1; then
    say "  MOPS filings refreshed"
  else
    say "  WARNING: fetch_announcements.py reported a failed source (see $LOG)"
  fi
  # Never sit at a credential prompt under cron.
  export GIT_TERMINAL_PROMPT=0
  # Pull before writing, so the rebase never meets uncommitted files.
  git -C "$dir" pull -q --rebase >>"$LOG" 2>&1 || { say "  WARNING: git pull --rebase failed in $dir"; return 1; }
  "$PYTHON" pipeline/export_daily.py --out "$dir" >>"$LOG" 2>&1 || { say "  WARNING: export_daily.py exited non-zero"; return 1; }
  as_of="$("$PYTHON" -c 'import json,sys;print(json.load(open(sys.argv[1]))["as_of"])' "$dir/market/latest.json")" \
    || { say "  WARNING: could not read $dir/market/latest.json"; return 1; }
  # The repo's own schema check (its CI runs the same). An invalid file is
  # thrown away rather than left behind to block the next run's rebase.
  if ! (cd "$dir" && "$PYTHON" tools/validate.py market/*.json) >>"$LOG" 2>&1; then
    git -C "$dir" checkout -q -- market/ >>"$LOG" 2>&1 || true
    git -C "$dir" clean -qf -- market/ >>"$LOG" 2>&1 || true
    say "  WARNING: market/*.json failed tools/validate.py; nothing committed (see $LOG)"
    return 1
  fi
  git -C "$dir" add -- market/ >>"$LOG" 2>&1 || { say "  WARNING: git add failed in $dir"; return 1; }
  if git -C "$dir" diff --cached --quiet -- market/; then
    say "  export unchanged for $as_of; nothing to commit"
  else
    git -C "$dir" commit -q -m "market: $as_of" -- market/ >>"$LOG" 2>&1 \
      || { say "  WARNING: git commit failed in $dir"; return 1; }
    say "  exported market summary for $as_of"
  fi
  # Push even when nothing new was committed: an earlier run's push may have failed.
  if ! git -C "$dir" push -q >>"$LOG" 2>&1; then
    # Most likely the remote moved; rebase onto it and try once more.
    sleep 5
    git -C "$dir" pull -q --rebase >>"$LOG" 2>&1 && git -C "$dir" push -q >>"$LOG" 2>&1 \
      || { say "  WARNING: git push failed twice in $dir"; return 1; }
  fi
}

if (( DO_EXPORT )); then
  if ! export_daily; then
    echo "daily_update.sh: export to DAILY_DATA_DIR failed; site data still updated (see $LOG)" >&2
  fi
fi

if (( DO_DEPLOY )); then
  if ! "$ROOT/run.sh" deploy >>"$LOG" 2>&1; then
    fail "run.sh deploy exited non-zero"
  fi
  say "  deployed to Cloudflare Pages"
fi

say "[$(date '+%F %T')] update done"
